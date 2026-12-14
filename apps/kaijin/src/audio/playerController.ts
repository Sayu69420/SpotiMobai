import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  MAX_VOLUME,
  MIN_VOLUME,
  createEmptyPlayerState,
  createEmptyQueueState,
  type AudioFilterPreset,
  type BridgeSettings,
  type EqualizerBand,
  type FavoriteEntry,
  type LibraryUpdateKind,
  type LibraryUpdatePayload,
  type LoopMode,
  type LoudnessMode,
  type PatchSettingsRequest,
  type PlayerState,
  type Playlist,
  type QueuePlayMode,
  type QueueState,
  type RemoteCommandPayload,
  type SearchResult,
  type SearchSource,
  type StateSnapshotPayload,
  type TimescaleState,
  type ToastPayload,
  type Track,
} from '@kaijin-re-zero/shared';
import type { KaijinConfig } from '../config.js';
import type { CacheRepository } from '../db/repositories/cacheRepo.js';
import type { EqRepository } from '../db/repositories/eqRepo.js';
import type { FavoritesRepository } from '../db/repositories/favoritesRepo.js';
import type { HistoryRepository } from '../db/repositories/historyRepo.js';
import type { PlaylistsRepository } from '../db/repositories/playlistsRepo.js';
import type { SettingsRepository } from '../db/repositories/settingsRepo.js';
import { fastYoutubeSearch } from '../services/fastYoutubeService.js';
import type { LocalMusicService } from '../services/localMusicService.js';
import { badRequest, notFound, serviceUnavailable } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';
import type { KaijinFilterManager } from './filterManager.js';
import type {
  LavalinkRestClient,
  LavalinkStats,
  LavalinkStatusSnapshot,
} from './lavalinkRestClient.js';

const log = createLogger('audio:controller');

const FAST_SEARCH_MEM_TTL_MS = 20 * 60 * 1000;
const FAST_SEARCH_MEM_MAX = 250;

export interface PlayerControllerEvents {
  playerUpdate: [state: PlayerState];
  queueUpdate: [queue: QueueState];
  libraryUpdate: [payload: LibraryUpdatePayload];
  settingsUpdate: [settings: BridgeSettings];
  toast: [payload: ToastPayload];
  remoteCommand: [command: RemoteCommandPayload];
}

export interface PlayerControllerDeps {
  config: KaijinConfig;
  lavalink: LavalinkRestClient;
  filterManager: KaijinFilterManager;
  historyRepo: HistoryRepository;
  favoritesRepo: FavoritesRepository;
  playlistsRepo: PlaylistsRepository;
  eqRepo: EqRepository;
  settingsRepo: SettingsRepository;
  localMusicService: LocalMusicService;
  cacheRepo?: CacheRepository;
}

function isHttpUrl(input: string): boolean {
  return /^https?:\/\//i.test(input.trim());
}

/**
 * Standalone desktop backend controller.
 * Handles multi-source search/resolution (Local Files, InnerTube, Lavalink v4 REST),
 * playlist import, settings persistence, library notifications, and local playback state
 * mirroring for Diagnostics and the optional LAN mobile remote.
 */
export class PlayerController extends EventEmitter<PlayerControllerEvents> {
  private playerState: PlayerState = createEmptyPlayerState();
  private queueState: QueueState = createEmptyQueueState();
  private stateVersion = 0;
  private lanRemoteToggleHandler: ((enabled: boolean) => Promise<void>) | null = null;

  private readonly memSearchCache = new Map<string, { result: SearchResult; expiresAt: number }>();
  private readonly inFlightSearches = new Map<string, Promise<SearchResult>>();

  constructor(private readonly deps: PlayerControllerDeps) {
    super();
    this.playerState.volume = this.getDefaultVolume();
    this.playerState.filters = this.deps.filterManager.getFiltersState();

    this.deps.lavalink.on('statusChange', () => {
      this.emit('settingsUpdate', this.getSettings());
    });
  }

  setLanRemoteToggleHandler(handler: (enabled: boolean) => Promise<void>): void {
    this.lanRemoteToggleHandler = handler;
  }

  isLavalinkConnected(): boolean {
    return this.deps.lavalink.isConnected();
  }

  getLavalinkStatus(): LavalinkStatusSnapshot {
    return this.deps.lavalink.getStatus();
  }

  getLavalinkStats(): LavalinkStats | null {
    return this.deps.lavalink.getStats();
  }

  getLavalinkPingMs(): number {
    return this.deps.lavalink.getPingMs();
  }

  getLavalinkVersion(): string | null {
    return this.deps.lavalink.getVersionString();
  }

  getStateVersion(): number {
    return this.stateVersion;
  }

  private bumpStateVersion(): number {
    this.stateVersion += 1;
    this.playerState.stateVersion = this.stateVersion;
    this.queueState.stateVersion = this.stateVersion;
    return this.stateVersion;
  }

  isLoudnessNormalizationEnabled(): boolean {
    return this.deps.settingsRepo.getAppSetting('loudness_normalization') === '1';
  }

  getLoudnessMode(): LoudnessMode {
    const raw = this.deps.settingsRepo.getAppSetting('loudness_mode');
    if (raw === 'quiet' || raw === 'normal' || raw === 'loud') {
      return raw;
    }
    return 'normal';
  }

  isSmoothVolumeRampEnabled(): boolean {
    const raw = this.deps.settingsRepo.getAppSetting('smooth_volume_ramp');
    return raw === null ? true : raw === '1';
  }

  isLanRemoteEnabled(): boolean {
    return this.deps.settingsRepo.getAppSetting('lan_remote_enabled') === '1';
  }

  getDefaultVolume(): number {
    const raw = this.deps.settingsRepo.getAppSetting('default_volume');
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(parsed)));
      }
    }
    return this.deps.config.defaultVolume;
  }

  getSettings(): BridgeSettings {
    return {
      bridgePort: this.deps.config.bridgePort,
      musicDir: this.deps.localMusicService.getMusicDir(),
      defaultVolume: this.getDefaultVolume(),
      lavalinkConnected: this.isLavalinkConnected(),
      lavalinkPort: this.deps.config.lavalinkPort,
      lavalinkMode: this.deps.config.lavalinkMode,
      loudnessNormalization: this.isLoudnessNormalizationEnabled(),
      loudnessMode: this.getLoudnessMode(),
      smoothVolumeRamp: this.isSmoothVolumeRampEnabled(),
      lanRemoteEnabled: this.isLanRemoteEnabled(),
    };
  }

  async patchSettings(patch: PatchSettingsRequest): Promise<BridgeSettings> {
    let localRescanned = false;

    if (patch.musicDir !== undefined) {
      const resolved = path.isAbsolute(patch.musicDir)
        ? patch.musicDir
        : path.resolve(this.deps.config.repoRoot, patch.musicDir);
      this.deps.settingsRepo.setAppSetting('music_dir', resolved);
      await this.deps.localMusicService.setMusicDir(resolved);
      localRescanned = true;
    }

    if (patch.defaultVolume !== undefined) {
      const clamped = Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(patch.defaultVolume)));
      this.deps.settingsRepo.setAppSetting('default_volume', String(clamped));
    }

    if (patch.loudnessNormalization !== undefined) {
      this.deps.settingsRepo.setAppSetting(
        'loudness_normalization',
        patch.loudnessNormalization ? '1' : '0',
      );
      this.playerState.loudnessNormalization = patch.loudnessNormalization;
      this.bumpStateVersion();
      this.emit('playerUpdate', this.getPlayerState());
    }

    if (patch.loudnessMode !== undefined) {
      this.deps.settingsRepo.setAppSetting('loudness_mode', patch.loudnessMode);
    }

    if (patch.smoothVolumeRamp !== undefined) {
      this.deps.settingsRepo.setAppSetting(
        'smooth_volume_ramp',
        patch.smoothVolumeRamp ? '1' : '0',
      );
    }

    if (patch.lanRemoteEnabled !== undefined) {
      this.deps.settingsRepo.setAppSetting(
        'lan_remote_enabled',
        patch.lanRemoteEnabled ? '1' : '0',
      );
      if (this.lanRemoteToggleHandler) {
        await this.lanRemoteToggleHandler(patch.lanRemoteEnabled);
      }
    }

    const updated = this.getSettings();
    this.emit('settingsUpdate', updated);
    if (localRescanned) {
      this.emit('libraryUpdate', { kind: 'local' });
    }
    return updated;
  }

  /** Called by the desktop renderer over Socket.io to keep backend mirror in sync. */
  syncLocalState(player: PlayerState, queue: QueueState): void {
    this.playerState = {
      ...player,
      loudnessNormalization: this.isLoudnessNormalizationEnabled(),
    };
    this.queueState = { ...queue };
    this.stateVersion = Math.max(this.stateVersion, player.stateVersion, queue.stateVersion);
  }

  getPlayerState(): PlayerState {
    return {
      ...this.playerState,
      pingMs: this.getLavalinkPingMs(),
      loudnessNormalization: this.isLoudnessNormalizationEnabled(),
      filters: this.deps.filterManager.getFiltersState(),
    };
  }

  getQueueState(): QueueState {
    return { ...this.queueState };
  }

  getSnapshot(): StateSnapshotPayload {
    return {
      player: this.getPlayerState(),
      queue: this.getQueueState(),
      settings: this.getSettings(),
    };
  }

  // --- Remote command relays (for optional LAN Mobile Remote) ---

  toggle(): PlayerState {
    this.emit('remoteCommand', { action: 'toggle' });
    return this.getPlayerState();
  }

  skip(): PlayerState {
    this.emit('remoteCommand', { action: 'skip' });
    return this.getPlayerState();
  }

  previous(): PlayerState {
    this.emit('remoteCommand', { action: 'previous' });
    return this.getPlayerState();
  }

  stop(): PlayerState {
    this.emit('remoteCommand', { action: 'stop' });
    return this.getPlayerState();
  }

  cycleLoop(): PlayerState {
    this.emit('remoteCommand', { action: 'loop' });
    return this.getPlayerState();
  }

  shuffle(): QueueState {
    this.emit('remoteCommand', { action: 'shuffle' });
    return this.getQueueState();
  }

  setVolume(volume: number): PlayerState {
    const clamped = Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(volume)));
    this.playerState.volume = clamped;
    this.emit('remoteCommand', { action: 'volume', volume: clamped });
    return this.getPlayerState();
  }

  seek(positionMs: number): PlayerState {
    const safePos = Math.max(0, Math.round(positionMs));
    this.playerState.positionMs = safePos;
    this.emit('remoteCommand', { action: 'seek', positionMs: safePos });
    return this.getPlayerState();
  }

  setLoop(mode: LoopMode): PlayerState {
    this.playerState.loop = mode;
    this.emit('remoteCommand', { action: 'loop' });
    return this.getPlayerState();
  }

  setAutoplay(enabled: boolean): PlayerState {
    this.playerState.autoplay = enabled;
    return this.getPlayerState();
  }

  setEq(input: { preset?: string; bands?: EqualizerBand[] }): PlayerState {
    const filters = this.deps.filterManager.setEq(input);
    this.playerState.filters = filters;
    this.bumpStateVersion();
    const state = this.getPlayerState();
    this.emit('playerUpdate', state);
    return state;
  }

  setFilter(preset: AudioFilterPreset | 'reset', enabled?: boolean): PlayerState {
    const filters = this.deps.filterManager.setFilterPreset(preset, enabled);
    this.playerState.filters = filters;
    this.bumpStateVersion();
    const state = this.getPlayerState();
    this.emit('playerUpdate', state);
    return state;
  }

  setTimescale(timescale: TimescaleState): PlayerState {
    const filters = this.deps.filterManager.setTimescale(timescale);
    this.playerState.filters = filters;
    this.bumpStateVersion();
    const state = this.getPlayerState();
    this.emit('playerUpdate', state);
    return state;
  }

  playTracks(opts: { tracks: Track[]; mode?: QueuePlayMode }): {
    player: PlayerState;
    queue: QueueState;
    addedCount: number;
  } {
    this.emit('remoteCommand', {
      action: 'play',
      tracks: opts.tracks,
      mode: opts.mode ?? 'now',
    });
    return {
      player: this.getPlayerState(),
      queue: this.getQueueState(),
      addedCount: opts.tracks.length,
    };
  }

  async playQuery(opts: {
    query: string;
    source?: SearchSource;
    mode?: QueuePlayMode;
  }): Promise<{
    player: PlayerState;
    queue: QueueState;
    addedCount: number;
  }> {
    const res = await this.search(opts.query, opts.source, 10);
    if (res.tracks.length === 0) {
      throw notFound(`No tracks found for "${opts.query}"`, 'NO_TRACKS_FOUND');
    }
    const chosen = res.loadType === 'playlist' ? res.tracks : [res.tracks[0]];
    return this.playTracks({ tracks: chosen, mode: opts.mode ?? 'end' });
  }

  // --- Search & Resolution ---

  private getMemCachedSearch(key: string): SearchResult | null {
    const entry = this.memSearchCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.memSearchCache.delete(key);
      return null;
    }
    this.memSearchCache.delete(key);
    this.memSearchCache.set(key, entry);
    return entry.result;
  }

  private setMemCachedSearch(key: string, result: SearchResult): void {
    if (this.memSearchCache.has(key)) {
      this.memSearchCache.delete(key);
    } else if (this.memSearchCache.size >= FAST_SEARCH_MEM_MAX) {
      const oldest = this.memSearchCache.keys().next().value;
      if (oldest !== undefined) this.memSearchCache.delete(oldest);
    }
    this.memSearchCache.set(key, {
      result,
      expiresAt: Date.now() + FAST_SEARCH_MEM_TTL_MS,
    });
  }

  searchInstantLocal(query: string, limit = 12): Track[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const clamped = Math.max(1, Math.min(30, limit));
    const matches: Track[] = [];
    const seen = new Set<string>();

    const tryAdd = (t: Track) => {
      if (matches.length >= clamped) return;
      if (!t.identifier || seen.has(t.identifier)) return;
      if (t.title.toLowerCase().includes(q) || t.author.toLowerCase().includes(q)) {
        seen.add(t.identifier);
        matches.push(t);
      }
    };

    for (const fav of this.deps.favoritesRepo.list()) {
      tryAdd(fav);
      if (matches.length >= clamped) return matches;
    }
    for (const file of this.deps.localMusicService.listFiles(q)) {
      tryAdd(this.deps.localMusicService.toTrack(file));
      if (matches.length >= clamped) return matches;
    }
    for (const hist of this.deps.historyRepo.listRecent({ limit: 80, unique: true })) {
      tryAdd(hist);
      if (matches.length >= clamped) return matches;
    }
    return matches;
  }

  async search(query: string, source?: SearchSource, limit = 15): Promise<SearchResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { source: source ?? 'youtube', loadType: 'empty', tracks: [] };
    }

    const clampedLimit = Math.max(1, Math.min(50, limit));

    if (source === 'local') {
      const files = this.deps.localMusicService.listFiles(trimmed).slice(0, clampedLimit);
      const tracks = files.map((f) => this.deps.localMusicService.toTrack(f));
      return {
        source: 'local',
        loadType: tracks.length > 0 ? 'search' : 'empty',
        tracks,
      };
    }

    const effectiveSource: SearchSource = source ?? (isHttpUrl(trimmed) ? 'url' : 'youtube');
    const normalizedQuery = trimmed.toLowerCase().replace(/\s+/g, ' ');
    const cacheKey = `${effectiveSource}::${normalizedQuery}`;

    if (!isHttpUrl(trimmed)) {
      const memHit = this.getMemCachedSearch(cacheKey);
      if (memHit) {
        return { ...memHit, tracks: memHit.tracks.slice(0, clampedLimit) };
      }

      if (this.deps.cacheRepo) {
        const dbHit = this.deps.cacheRepo.get<SearchResult>('search', cacheKey);
        if (dbHit) {
          this.setMemCachedSearch(cacheKey, dbHit);
          return { ...dbHit, tracks: dbHit.tracks.slice(0, clampedLimit) };
        }
      }

      const inFlight = this.inFlightSearches.get(cacheKey);
      if (inFlight) {
        const res = await inFlight;
        return { ...res, tracks: res.tracks.slice(0, clampedLimit) };
      }
    }

    const executeSearch = async (): Promise<SearchResult> => {
      // 1. Fast direct YouTube search (~500ms) for youtube/ytmusic text queries
      if (!isHttpUrl(trimmed) && (effectiveSource === 'youtube' || effectiveSource === 'ytmusic')) {
        try {
          const fastTracks = await fastYoutubeSearch(
            trimmed,
            Math.max(clampedLimit, 15),
            effectiveSource,
          );
          if (fastTracks.length > 0) {
            const fastResult: SearchResult = {
              source: effectiveSource,
              loadType: 'search',
              playlistName: null,
              tracks: fastTracks,
            };
            this.setMemCachedSearch(cacheKey, fastResult);
            this.deps.cacheRepo?.set('search', cacheKey, fastResult, FAST_SEARCH_MEM_TTL_MS);
            return fastResult;
          }
        } catch (err) {
          log.debug(`Fast YouTube search fallback to Lavalink for "${trimmed}":`, err);
        }
      }

      // 2. Local Lavalink v4 REST /v4/loadtracks
      if (!this.deps.lavalink.isConnected()) {
        await this.deps.lavalink.checkHealth();
      }
      if (!this.deps.lavalink.isConnected()) {
        throw serviceUnavailable(
          'Local Lavalink audio server is not connected yet.',
          'LAVALINK_UNAVAILABLE',
        );
      }

      let res = await this.deps.lavalink.search(trimmed, effectiveSource);
      if (
        !isHttpUrl(trimmed) &&
        effectiveSource === 'ytmusic' &&
        (res.loadType === 'error' || res.tracks.length === 0)
      ) {
        res = await this.deps.lavalink.search(trimmed, 'youtube');
      }

      const tracks = res.tracks.slice(0, Math.max(clampedLimit, 15));
      const searchResult: SearchResult = {
        source: effectiveSource,
        loadType: res.loadType,
        playlistName: res.playlistName,
        tracks,
      };

      if (!isHttpUrl(trimmed) && tracks.length > 0) {
        this.setMemCachedSearch(cacheKey, searchResult);
        this.deps.cacheRepo?.set('search', cacheKey, searchResult, FAST_SEARCH_MEM_TTL_MS);
      }

      return searchResult;
    };

    if (!isHttpUrl(trimmed)) {
      const promise = executeSearch();
      this.inFlightSearches.set(cacheKey, promise);
      try {
        const result = await promise;
        return { ...result, tracks: result.tracks.slice(0, clampedLimit) };
      } finally {
        this.inFlightSearches.delete(cacheKey);
      }
    }

    const result = await executeSearch();
    return { ...result, tracks: result.tracks.slice(0, clampedLimit) };
  }

  async importPlaylist(url: string, customName?: string): Promise<Playlist> {
    const trimmedUrl = url.trim();
    if (!isHttpUrl(trimmedUrl)) {
      throw badRequest('Provide a valid playlist URL to import', 'INVALID_PLAYLIST_URL');
    }

    if (!this.deps.lavalink.isConnected()) {
      await this.deps.lavalink.checkHealth();
    }
    if (!this.deps.lavalink.isConnected()) {
      throw serviceUnavailable(
        'Local Lavalink audio server is not connected yet.',
        'LAVALINK_UNAVAILABLE',
      );
    }

    const loaded = await this.deps.lavalink.loadTracks(trimmedUrl);
    if (loaded.tracks.length === 0) {
      throw notFound('No tracks found at that playlist URL', 'PLAYLIST_EMPTY');
    }

    const baseName = (customName?.trim() || loaded.playlistName || 'Imported Playlist').slice(
      0,
      90,
    );
    let finalName = baseName;
    const existingNames = new Set(
      this.deps.playlistsRepo.listSummaries().map((p) => p.name.toLowerCase()),
    );
    let suffix = 2;
    while (existingNames.has(finalName.toLowerCase())) {
      finalName = `${baseName} (${suffix})`;
      suffix += 1;
    }

    const created = this.deps.playlistsRepo.create({
      name: finalName,
      description: `Imported from ${trimmedUrl}`,
      coverUrl: loaded.tracks[0]?.artworkUrl ?? null,
      sourceUrl: trimmedUrl,
    });
    const populated = this.deps.playlistsRepo.addTracks(created.id, loaded.tracks);
    this.notifyLibraryUpdated('playlists');
    return populated ?? created;
  }

  toggleFavoriteTrack(track: Track): { isFavorited: boolean; item?: FavoriteEntry } {
    const result = this.deps.favoritesRepo.toggle(track);
    if (this.playerState.currentTrack?.identifier === track.identifier) {
      this.playerState.isFavorited = result.isFavorited;
      this.bumpStateVersion();
      this.emit('playerUpdate', this.getPlayerState());
    }
    this.notifyLibraryUpdated('favorites');
    return result;
  }

  notifyLibraryUpdated(kind: LibraryUpdateKind): void {
    this.emit('libraryUpdate', { kind });
  }

  shutdown(): void {
    this.memSearchCache.clear();
    this.inFlightSearches.clear();
  }
}
