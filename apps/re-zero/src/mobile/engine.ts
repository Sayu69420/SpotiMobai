import {
  AddPlaylistTracksRequestSchema,
  AUDIO_FILTER_PRESETS,
  ClientDiagnosticEventSchema,
  CreateEqPresetRequestSchema,
  CreatePlaylistRequestSchema,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_VOLUME,
  FavoriteToggleRequestSchema,
  HistoryQuerySchema,
  ImportPlaylistRequestSchema,
  ListeningCommitRequestSchema,
  LocalFilesQuerySchema,
  LyricsQuerySchema,
  MAX_VOLUME,
  MIN_VOLUME,
  PatchCacheConfigRequestSchema,
  PatchSettingsRequestSchema,
  PlaybackSessionSchema,
  PlayPlaylistRequestSchema,
  PlayerEqRequestSchema,
  PlayerFilterRequestSchema,
  PlayerLoopRequestSchema,
  PlayerSeekRequestSchema,
  PlayerSkipRequestSchema,
  PlayerTimescaleRequestSchema,
  PlayerToggleFeatureRequestSchema,
  PlayerVolumeRequestSchema,
  QueueJumpRequestSchema,
  QueueMoveRequestSchema,
  QueuePlayRequestSchema,
  RecordHistoryBodySchema,
  RelatedTracksRequestSchema,
  ReorderPlaylistTracksRequestSchema,
  SearchQuerySchema,
  SpotifyCredentialsRequestSchema,
  StatsQuerySchema,
  UpdatePlaylistRequestSchema,
  createEmptyPlayerState,
  createEmptyQueueState,
  createFlatEqBands,
  isSameTrackId,
  parseCanonicalTrackId,
  type AddPlaylistTracksRequest,
  type ArtistProfile,
  type AudioEngineStatus,
  type AudioFilterPreset,
  type AudioFiltersState,
  type BridgeSettings,
  type CachedTrackEntry,
  type CachedTracksResponse,
  type ClearHistoryResponse,
  type ClientDiagnosticEvent,
  type CreateEqPresetRequest,
  type CreatePlaylistRequest,
  type DailyMix,
  type DeleteResponse,
  type DiagnosticsSnapshot,
  type DiscoveryHomeResponse,
  type EqPresetRecord,
  type EqPresetsResponse,
  type EqualizerBand,
  type FavoriteToggleRequest,
  type FavoriteToggleResponse,
  type FavoritesResponse,
  type HealthStatus,
  type HistoryResponse,
  type ImportPlaylistRequest,
  type LibraryUpdateKind,
  type LibraryUpdatePayload,
  type ListeningCommitRequest,
  type ListeningStats,
  type LocalAudioFile,
  type LocalFilesResponse,
  type LocalRescanResponse,
  type LogEntry,
  type LyricsResponse,
  type MediaCacheStats,
  type PatchCacheConfigRequest,
  type PatchSettingsRequest,
  type PlaybackSession,
  type PlayerEqRequest,
  type PlayerFilterRequest,
  type PlayerLoopRequest,
  type PlayerSeekRequest,
  type PlayerSkipRequest,
  type PlayerSnapshotResponse,
  type PlayerState,
  type PlayerTimescaleRequest,
  type PlayerToggleFeatureRequest,
  type PlayerVolumeRequest,
  type Playlist,
  type PlaylistSummary,
  type PlaylistsResponse,
  type QueueJumpRequest,
  type QueueMoveRequest,
  type QueuePlayRequest,
  type QueuePlayResponse,
  type QueueState,
  type RecordHistoryBody,
  type RelatedTracksRequest,
  type RelatedTracksResponse,
  type RemoteCommandPayload,
  type RemoteStatus,
  type ReorderPlaylistTracksRequest,
  type SearchFilterSource,
  type SearchResult,
  type SearchSource,
  type SpotifyCredentialsRequest,
  type SpotifyCredentialsResponse,
  type StateSnapshotPayload,
  type TimescaleState,
  type ToastPayload,
  type Track,
  type UpdatePlaylistRequest,
  type YtDlpCheckUpdateResponse,
  type YtDlpUpdateResponse,
} from '@kaijin-re-zero/shared';
import type { z } from 'zod';
import { ArtistProfileService } from './artistProfileService';
import { AudioSourceService } from './audioSourceService';
import { DiscoveryService } from './discoveryService';
import { createLogger, getRecentLogs, onLogEntry } from './logger';
import { LyricsService } from './lyricsService';
import {
  EngineError,
  EqRepository,
  FavoritesRepository,
  HistoryRepository,
  PlaylistsRepository,
  SessionRepository,
  badRequest,
  getAppSettings,
  getProfileSettings,
  notFound,
  normalizeEqBands,
  patchAppSettings,
  patchProfileSettings,
} from './repos';
import { isNativeCapacitor, isTauriDesktop } from './mode';
import { getMobileFetchProxyBase } from './net';
import { ReZeroNative, type NativeLocalAudioFile } from './nativePlugin';
import { storeGetJson, storeRemove, storeSetJson } from './storage';
import type { PreferAudioFormat, ResolvedAudioStream } from './types';

const log = createLogger('mobile:engine');
const clientAudioLog = createLogger('client:audio-pipeline');

const DEFAULT_MUSIC_DIR = '/storage/emulated/0/Music';
const FAST_SEARCH_MEM_TTL_MS = 20 * 60 * 1000;
const FAST_SEARCH_MEM_MAX = 250;
const SEARCH_CACHE_STORE_KEY = 'searchCache';
const TIMESCALE_STORE_KEY = 'timescale';
const TIMESCALE_PRESETS = new Set<AudioFilterPreset>(['nightcore', 'slowed', 'vaporwave']);
const UPSTREAM_DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const LOCAL_AUDIO_FORMATS = new Set(['mp3', 'flac', 'wav', 'ogg']);

function localAudioMimeInfo(path: string, title?: string): { mime: string; codec: string } {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    decoded = path;
  }
  const lower = `${decoded} ${title ?? ''}`.toLowerCase();
  if (lower.includes('.flac')) return { mime: 'audio/flac', codec: 'FLAC' };
  if (lower.includes('.wav')) return { mime: 'audio/wav', codec: 'PCM' };
  if (lower.includes('.ogg')) return { mime: 'audio/ogg', codec: 'Vorbis' };
  return { mime: 'audio/mpeg', codec: 'MP3' };
}

function toLocalAudioFile(raw: NativeLocalAudioFile): LocalAudioFile | null {
  if (!raw || typeof raw.id !== 'string' || typeof raw.relativePath !== 'string') return null;
  const format = String(raw.format || '').toLowerCase();
  if (!LOCAL_AUDIO_FORMATS.has(format)) return null;
  return {
    id: raw.id,
    filename: raw.filename || raw.title || 'Unknown',
    relativePath: raw.relativePath,
    title: raw.title || raw.filename || 'Unknown',
    artist: raw.artist || 'Unknown Artist',
    album: raw.album ?? null,
    durationMs: Number.isFinite(raw.durationMs) && raw.durationMs > 0 ? raw.durationMs : 0,
    format: format as LocalAudioFile['format'],
    sizeBytes: Number.isFinite(raw.sizeBytes) && raw.sizeBytes > 0 ? raw.sizeBytes : 0,
    artworkUrl: raw.artworkUrl ?? null,
  };
}
const VALID_SOURCES = new Set<SearchSource>([
  'ytmusic',
  'youtube',
  'soundcloud',
  'spotify',
  'bandcamp',
  'local',
  'url',
]);

export interface MobileEngineEvents {
  'settings:update': BridgeSettings;
  'library:update': LibraryUpdatePayload;
  'player:update': PlayerState;
  'queue:update': QueueState;
  'toast:notify': ToastPayload;
  'diagnostics:log': LogEntry;
  'remote:status': RemoteStatus;
  'remote:command': RemoteCommandPayload;
}
export type MobileEngineEventName = keyof MobileEngineEvents;
type EngineListener = (payload: unknown) => void;

export interface EngineRequestOptions {
  method: string;
  endpoint: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface AudioStreamProxyParams {
  identifier?: string;
  uri?: string;
  localPath?: string;
  prefer?: string;
  refresh?: string;
  attempt?: string;
  title?: string;
  author?: string;
  artworkUrl?: string;
  durationMs?: string;
  isrc?: string;
  source?: string;
}

export interface AudioMeta {
  codec: string | null;
  bitrateKbps: number | null;
  sampleRate: number | null;
  itag: number | null;
  loudnessDb: number | null;
  contentLength: number | null;
}

export interface ProxyResolvedStream {
  url: string;
  userAgent: string;
  headers: Record<string, string> | null;
  contentType: string;
  codec: string | null;
  bitrateKbps: number | null;
  sampleRate: number | null;
  itag: number | null;
  loudnessDb: number | null;
  contentLength: number | null;
  isHls: boolean;
  sourceProvider: string | null;
  expiresAt: number | null;
}

export interface StreamTarget {
  targetKey: string;
  canonicalTarget: string;
  resolvedSource?: SearchSource;
}

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new EngineError(400, 'VALIDATION_ERROR', 'Request validation failed', result.error.issues);
  }
  return result.data;
}

function clampVolume(value: number): number {
  return Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(value)));
}

function isHttpOrSpotifyUrl(input: string): boolean {
  const trimmed = input.trim();
  return /^https?:\/\//i.test(trimmed) || /^spotify:(?:track|album|playlist|artist):/i.test(trimmed);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toQueryStringRecord(
  query?: Record<string, string | number | boolean | null | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!query) return out;
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') {
      out[key] = String(value);
    }
  }
  return out;
}

/** Extracts a canonical stream target from identifier/uri/source, mirroring kaijin's bridge. */
export function buildStreamTarget(
  identifier?: string,
  uri?: string,
  source?: string,
): StreamTarget | null {
  const trimmedId = identifier?.trim() || '';
  const trimmedUri = uri?.trim() || '';
  const parsedId = trimmedId ? parseCanonicalTrackId(trimmedId) : null;
  const resolvedSource =
    source && VALID_SOURCES.has(source as SearchSource)
      ? (source as SearchSource)
      : parsedId?.source ?? undefined;

  if (parsedId && parsedId.prefix && parsedId.prefix !== 'local') {
    return {
      targetKey: parsedId.canonicalId,
      canonicalTarget: parsedId.canonicalId,
      resolvedSource,
    };
  }

  if (trimmedUri && (/^https?:\/\//i.test(trimmedUri) || /^spotify:/i.test(trimmedUri))) {
    return {
      targetKey: trimmedUri,
      canonicalTarget: trimmedUri,
      resolvedSource,
    };
  }

  if (trimmedId && /^https?:\/\//i.test(trimmedId)) {
    return {
      targetKey: trimmedId,
      canonicalTarget: trimmedId,
      resolvedSource,
    };
  }

  return null;
}

export function inferMetaFromResolvedStream(stream: ResolvedAudioStream): AudioMeta {
  const ct = (stream.contentType || 'audio/webm').toLowerCase();
  const isOpus = ct.includes('webm') || ct.includes('opus') || ct.includes('ogg');
  const isAac = ct.includes('mp4') || ct.includes('aac');
  return {
    codec: stream.codec ?? (isOpus ? 'Opus 48kHz' : isAac ? 'AAC' : stream.contentType),
    bitrateKbps: stream.bitrateKbps ?? (isOpus ? 160 : isAac ? 128 : null),
    sampleRate: stream.sampleRate ?? (isOpus ? 48000 : 44100),
    itag: stream.itag ?? null,
    loudnessDb: stream.loudnessDb ?? null,
    contentLength: stream.contentLength ?? null,
  };
}

interface PersistedSearchEntry {
  result: SearchResult;
  expiresAt: number;
}

interface PlayQueryOptions {
  query: string;
  source?: SearchFilterSource;
  mode?: 'now' | 'next' | 'end';
}

export class MobileEngine {
  readonly historyRepo = new HistoryRepository();
  readonly favoritesRepo = new FavoritesRepository();
  readonly playlistsRepo = new PlaylistsRepository();
  readonly eqRepo = new EqRepository();
  readonly sessionRepo = new SessionRepository();
  readonly audioSourceService = new AudioSourceService();
  readonly lyricsService = new LyricsService();
  readonly discoveryService: DiscoveryService;
  readonly artistProfileService: ArtistProfileService;

  private readonly startedAt = Date.now();
  private readonly listeners = new Map<MobileEngineEventName, Set<EngineListener>>();
  private readonly memSearchCache = new Map<string, { result: SearchResult; expiresAt: number }>();
  private readonly inFlightSearches = new Map<string, Promise<SearchResult>>();

  private playerState: PlayerState = createEmptyPlayerState();
  private queueState: QueueState = createEmptyQueueState();
  private stateVersion = 0;
  private booted = false;

  constructor() {
    this.discoveryService = new DiscoveryService({
      historyRepo: this.historyRepo,
      favoritesRepo: this.favoritesRepo,
      search: (query, source, limit) => this.search(query, source, limit),
      getUpNext: (videoIdOrCanonical, limit) =>
        this.audioSourceService.getUpNext(videoIdOrCanonical, limit),
      isAudioEngineReady: () => this.isAudioEngineReady(),
    });
    this.artistProfileService = new ArtistProfileService(this.historyRepo, this.audioSourceService);

    const settings = getAppSettings();
    const profile = getProfileSettings();
    this.playerState.volume = clampVolume(
      typeof settings.defaultVolume === 'number' ? settings.defaultVolume : DEFAULT_VOLUME,
    );
    this.playerState.loop = profile.loopMode;
    this.playerState.autoplay = profile.autoplay;
    this.playerState.loudnessNormalization = Boolean(settings.loudnessNormalization);
    this.playerState.filters = this.getFiltersState();

    this.audioSourceService.onStatusChange(() => {
      this.emit('settings:update', this.getSettings());
    });
    onLogEntry((entry) => {
      this.emit('diagnostics:log', entry);
    });
  }

  // --- Lifecycle & events ---

  async init(): Promise<AudioEngineStatus> {
    if (!this.booted) {
      this.booted = true;
      try {
        await this.audioSourceService.init();
      } catch (err) {
        log.warn('Audio engine init failed:', err);
      }
    }
    return this.audioSourceService.getStatus();
  }

  on<K extends MobileEngineEventName>(
    event: K,
    listener: (payload: MobileEngineEvents[K]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as EngineListener;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
      if (set && set.size === 0) this.listeners.delete(event);
    };
  }

  private emit<K extends MobileEngineEventName>(event: K, payload: MobileEngineEvents[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of Array.from(set)) {
      try {
        listener(payload);
      } catch (err) {
        log.debug(`Listener for "${event}" failed:`, err);
      }
    }
  }

  notifyLibraryUpdated(kind: LibraryUpdateKind): void {
    this.emit('library:update', { kind });
  }

  pushToast(level: ToastPayload['level'], message: string): void {
    this.emit('toast:notify', { level, message });
  }

  // --- Settings ---

  private get defaultVolume(): number {
    const s = getAppSettings();
    return clampVolume(typeof s.defaultVolume === 'number' ? s.defaultVolume : DEFAULT_VOLUME);
  }

  getSettings(): BridgeSettings {
    const s = getAppSettings();
    const status = this.audioSourceService.getStatus();
    return {
      bridgePort: status.proxyPort ?? DEFAULT_BRIDGE_PORT,
      musicDir: s.musicDir || (isTauriDesktop() ? '' : DEFAULT_MUSIC_DIR),
      defaultVolume: this.defaultVolume,
      audioEngineReady: this.isAudioEngineReady(),
      spotifyConfigured: this.audioSourceService.spotifyProvider.isOAuthConfigured(),
      loudnessNormalization: Boolean(s.loudnessNormalization),
      loudnessMode: s.loudnessMode === 'quiet' || s.loudnessMode === 'loud' ? s.loudnessMode : 'normal',
      smoothVolumeRamp: s.smoothVolumeRamp !== undefined ? Boolean(s.smoothVolumeRamp) : true,
      lanRemoteEnabled: false,
    };
  }

  private isAudioEngineReady(): boolean {
    const status = this.audioSourceService.getStatus();
    return status.state === 'ready' || status.state === 'fallback';
  }

  private async patchSettings(raw: unknown): Promise<BridgeSettings> {
    const body: PatchSettingsRequest = parseOrThrow(PatchSettingsRequestSchema, raw ?? {});
    let localRescanned = false;
    const patch: Parameters<typeof patchAppSettings>[0] = {};

    if (body.musicDir !== undefined) {
      patch.musicDir = body.musicDir;
      localRescanned = true;
    }
    if (body.defaultVolume !== undefined) {
      patch.defaultVolume = clampVolume(body.defaultVolume);
    }
    if (body.loudnessNormalization !== undefined) {
      patch.loudnessNormalization = body.loudnessNormalization;
      this.playerState.loudnessNormalization = body.loudnessNormalization;
      this.bumpStateVersion();
      this.emit('player:update', this.getPlayerState());
    }
    if (body.loudnessMode !== undefined) {
      patch.loudnessMode = body.loudnessMode;
    }
    if (body.smoothVolumeRamp !== undefined) {
      patch.smoothVolumeRamp = body.smoothVolumeRamp;
    }
    if (body.lanRemoteEnabled !== undefined) {
      patch.lanRemoteEnabled = false;
    }
    if (Object.keys(patch).length > 0) {
      patchAppSettings(patch);
    }
    if (body.spotifyClientId !== undefined || body.spotifyClientSecret !== undefined) {
      this.audioSourceService.updateSpotifyCredentials({
        clientId: body.spotifyClientId,
        clientSecret: body.spotifyClientSecret,
      });
      this.clearSearchCache();
    }

    const updated = this.getSettings();
    this.emit('settings:update', updated);
    if (localRescanned) {
      this.emit('library:update', { kind: 'local' });
    }
    return updated;
  }

  // --- Player mirror state ---

  private bumpStateVersion(): number {
    this.stateVersion += 1;
    this.playerState.stateVersion = this.stateVersion;
    this.queueState.stateVersion = this.stateVersion;
    return this.stateVersion;
  }

  getPlayerState(): PlayerState {
    return {
      ...this.playerState,
      pingMs: 0,
      loudnessNormalization: Boolean(getAppSettings().loudnessNormalization),
      filters: this.getFiltersState(),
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

  /** Called via socket 'player:sync' to keep the engine's mirror in sync with the renderer. */
  syncLocalState(player: PlayerState, queue: QueueState): void {
    if (!player || !queue) return;
    this.playerState = {
      ...player,
      loudnessNormalization: Boolean(getAppSettings().loudnessNormalization),
    };
    this.queueState = { ...queue };
    this.stateVersion = Math.max(
      this.stateVersion,
      Number.isFinite(player.stateVersion) ? player.stateVersion : 0,
      Number.isFinite(queue.stateVersion) ? queue.stateVersion : 0,
    );
  }

  private emitRemoteCommand(command: RemoteCommandPayload): void {
    this.emit('remote:command', command);
  }

  // --- Filters / DSP settings ---

  private getTimescale(): TimescaleState | null {
    const raw = storeGetJson<Partial<TimescaleState> | null>(TIMESCALE_STORE_KEY, null);
    if (!raw || typeof raw !== 'object') return null;
    const speed = Number(raw.speed);
    const pitch = Number(raw.pitch);
    const rate = Number(raw.rate);
    if (![speed, pitch, rate].every((v) => Number.isFinite(v) && v >= 0.5 && v <= 2.0)) {
      return null;
    }
    return { speed, pitch, rate };
  }

  private getFiltersState(): AudioFiltersState {
    const profile = getProfileSettings();
    const timescale = this.getTimescale();
    return {
      activePresets: [...profile.activeFilters],
      eqPreset: profile.eqPreset,
      eqBands: profile.eqBands.map((b) => ({ ...b })),
      ...(timescale ? { timescale: { ...timescale } } : {}),
    };
  }

  private setEq(input: { preset?: string; bands?: EqualizerBand[] }): AudioFiltersState {
    let eqPreset = 'custom';
    let eqBands: EqualizerBand[];
    const trimmedPreset = input.preset?.trim();
    const hasBands = Array.isArray(input.bands) && input.bands.length > 0;

    if (trimmedPreset && trimmedPreset.toLowerCase() === 'custom' && hasBands) {
      eqPreset = 'custom';
      eqBands = normalizeEqBands(input.bands!);
    } else if (trimmedPreset) {
      const found = this.eqRepo.getByName(trimmedPreset);
      if (!found) {
        throw notFound(`EQ preset "${trimmedPreset}" not found`, 'EQ_PRESET_NOT_FOUND');
      }
      eqPreset = found.name;
      eqBands = found.bands.map((b) => ({ ...b }));
    } else if (hasBands) {
      eqPreset = 'custom';
      eqBands = normalizeEqBands(input.bands!);
    } else {
      throw badRequest('Either preset or bands must be provided', 'INVALID_EQ_REQUEST');
    }

    patchProfileSettings({ eqPreset, eqBands });
    return this.getFiltersState();
  }

  private setFilterPreset(
    preset: AudioFilterPreset | 'reset',
    enabled?: boolean,
  ): AudioFiltersState {
    const current = getProfileSettings();
    if (preset === 'reset') {
      storeRemove(TIMESCALE_STORE_KEY);
      patchProfileSettings({
        activeFilters: [],
        eqPreset: 'flat',
        eqBands: createFlatEqBands(),
      });
      return this.getFiltersState();
    }
    if (!AUDIO_FILTER_PRESETS.includes(preset)) {
      throw badRequest(`Unknown audio filter preset "${preset}"`, 'INVALID_FILTER_PRESET');
    }
    const active = new Set<AudioFilterPreset>(current.activeFilters);
    const shouldEnable = enabled !== undefined ? enabled : !active.has(preset);
    if (shouldEnable) {
      if (TIMESCALE_PRESETS.has(preset)) {
        for (const tsPreset of TIMESCALE_PRESETS) active.delete(tsPreset);
      }
      active.add(preset);
    } else {
      active.delete(preset);
    }
    patchProfileSettings({ activeFilters: Array.from(active) });
    return this.getFiltersState();
  }

  private setTimescale(timescale: TimescaleState): AudioFiltersState {
    const clamped: TimescaleState = {
      speed: Math.max(0.5, Math.min(2.0, timescale.speed)),
      pitch: Math.max(0.5, Math.min(2.0, timescale.pitch)),
      rate: Math.max(0.5, Math.min(2.0, timescale.rate)),
    };
    const isNeutral =
      Math.abs(clamped.speed - 1) < 0.005 &&
      Math.abs(clamped.pitch - 1) < 0.005 &&
      Math.abs(clamped.rate - 1) < 0.005;
    if (isNeutral) storeRemove(TIMESCALE_STORE_KEY);
    else storeSetJson(TIMESCALE_STORE_KEY, clamped);
    return this.getFiltersState();
  }

  private applyFilters(filters: AudioFiltersState): PlayerState {
    this.playerState.filters = filters;
    this.bumpStateVersion();
    const state = this.getPlayerState();
    this.emit('player:update', state);
    return state;
  }

  // --- Search ---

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
    if (this.memSearchCache.has(key)) this.memSearchCache.delete(key);
    else if (this.memSearchCache.size >= FAST_SEARCH_MEM_MAX) {
      const oldest = this.memSearchCache.keys().next().value;
      if (oldest !== undefined) this.memSearchCache.delete(oldest);
    }
    this.memSearchCache.set(key, { result, expiresAt: Date.now() + FAST_SEARCH_MEM_TTL_MS });
  }

  private loadPersistedSearchCache(): Record<string, PersistedSearchEntry> {
    const stored = storeGetJson<Record<string, PersistedSearchEntry>>(SEARCH_CACHE_STORE_KEY, {});
    return stored && typeof stored === 'object' ? stored : {};
  }

  private getPersistedSearch(key: string): SearchResult | null {
    const cache = this.loadPersistedSearchCache();
    const entry = cache[key];
    if (!entry || typeof entry.expiresAt !== 'number' || entry.expiresAt <= Date.now()) {
      if (entry) {
        delete cache[key];
        storeSetJson(SEARCH_CACHE_STORE_KEY, cache);
      }
      return null;
    }
    return entry.result;
  }

  private setPersistedSearch(key: string, result: SearchResult): void {
    const cache = this.loadPersistedSearchCache();
    const now = Date.now();
    for (const [k, v] of Object.entries(cache)) {
      if (!v || typeof v.expiresAt !== 'number' || v.expiresAt <= now) delete cache[k];
    }
    const keys = Object.keys(cache);
    if (keys.length >= FAST_SEARCH_MEM_MAX && !cache[key]) {
      keys.sort((a, b) => (cache[a]?.expiresAt ?? 0) - (cache[b]?.expiresAt ?? 0));
      for (const k of keys.slice(0, keys.length - FAST_SEARCH_MEM_MAX + 1)) delete cache[k];
    }
    cache[key] = { result, expiresAt: now + FAST_SEARCH_MEM_TTL_MS };
    storeSetJson(SEARCH_CACHE_STORE_KEY, cache);
  }

  private getSearchCacheCount(): number {
    const cache = this.loadPersistedSearchCache();
    const now = Date.now();
    return Object.values(cache).filter((v) => v && typeof v.expiresAt === 'number' && v.expiresAt > now)
      .length;
  }

  private clearSearchCache(): void {
    this.memSearchCache.clear();
    this.inFlightSearches.clear();
    storeRemove(SEARCH_CACHE_STORE_KEY);
  }

  searchInstantLocal(query: string, limit = 12): Track[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const clamped = Math.max(1, Math.min(30, limit));
    const matches: Track[] = [];
    const seen = new Set<string>();
    const tryAdd = (t: Track) => {
      if (matches.length >= clamped) return;
      if (!t.identifier) return;
      for (const existing of seen) {
        if (isSameTrackId(existing, t.identifier)) return;
      }
      if (t.title.toLowerCase().includes(q) || t.author.toLowerCase().includes(q)) {
        seen.add(t.identifier);
        matches.push(t);
      }
    };
    for (const fav of this.favoritesRepo.list()) {
      tryAdd(fav);
      if (matches.length >= clamped) return matches;
    }
    for (const hist of this.historyRepo.listRecent({ limit: 80, unique: true })) {
      tryAdd(hist);
      if (matches.length >= clamped) return matches;
    }
    return matches;
  }

  async search(
    query: string,
    source?: SearchFilterSource,
    limit = 15,
    signal?: AbortSignal,
  ): Promise<SearchResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { source: source ?? 'all', loadType: 'empty', tracks: [] };
    }
    const clampedLimit = Math.max(1, Math.min(50, limit));

    if (source === 'local') {
      return { source: 'local', loadType: 'empty', tracks: [] };
    }

    const isUrl = isHttpOrSpotifyUrl(trimmed);
    const effectiveSource: SearchFilterSource = source ?? (isUrl ? 'url' : 'all');
    const normalizedQuery = trimmed.toLowerCase().replace(/\s+/g, ' ');
    const cacheKey = `v2::${effectiveSource}::${normalizedQuery}`;

    if (!isUrl) {
      const memHit = this.getMemCachedSearch(cacheKey);
      if (memHit) {
        return { ...memHit, tracks: memHit.tracks.slice(0, clampedLimit) };
      }
      const persistedHit = this.getPersistedSearch(cacheKey);
      if (persistedHit) {
        this.setMemCachedSearch(cacheKey, persistedHit);
        return { ...persistedHit, tracks: persistedHit.tracks.slice(0, clampedLimit) };
      }
      const inFlight = this.inFlightSearches.get(cacheKey);
      if (inFlight) {
        const res = await inFlight;
        return { ...res, tracks: res.tracks.slice(0, clampedLimit) };
      }
    }

    const executeSearch = async (): Promise<SearchResult> => {
      const res = await this.audioSourceService.search(
        trimmed,
        effectiveSource,
        Math.max(clampedLimit, 15),
        signal,
      );
      const shouldCache =
        !isUrl &&
        res.tracks.length > 0 &&
        !res.needsSpotifyAuth &&
        (!res.providerErrors || Object.keys(res.providerErrors).length === 0);
      if (shouldCache) {
        this.setMemCachedSearch(cacheKey, res);
        this.setPersistedSearch(cacheKey, res);
      }
      return res;
    };

    if (!isUrl) {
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

  // --- Queue / play helpers ---

  private playTracks(opts: {
    tracks: Track[];
    mode?: 'now' | 'next' | 'end';
  }): { player: PlayerState; queue: QueueState; addedCount: number } {
    this.emitRemoteCommand({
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

  private async playQuery(opts: PlayQueryOptions): Promise<{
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

  private async importPlaylist(url: string, customName?: string): Promise<Playlist> {
    const trimmedUrl = url.trim();
    if (!isHttpOrSpotifyUrl(trimmedUrl)) {
      throw badRequest('Provide a valid playlist URL to import', 'INVALID_PLAYLIST_URL');
    }
    const loaded = await this.audioSourceService.resolveUrl(trimmedUrl);
    if (loaded.tracks.length === 0) {
      throw notFound('No tracks found at that playlist URL', 'PLAYLIST_EMPTY');
    }
    const baseName = (customName?.trim() || loaded.playlistName || 'Imported Playlist').slice(0, 90);
    let finalName = baseName;
    const existingNames = new Set(this.playlistsRepo.listSummaries().map((p) => p.name.toLowerCase()));
    let suffix = 2;
    while (existingNames.has(finalName.toLowerCase())) {
      finalName = `${baseName} (${suffix})`;
      suffix += 1;
    }
    const created = this.playlistsRepo.create({
      name: finalName,
      description: `Imported from ${trimmedUrl}`,
      coverUrl: loaded.tracks[0]?.artworkUrl ?? null,
      sourceUrl: trimmedUrl,
    });
    const populated = this.playlistsRepo.addTracks(created.id, loaded.tracks);
    this.notifyLibraryUpdated('playlists');
    log.info(`Imported playlist "${finalName}" (${loaded.tracks.length} tracks)`);
    return populated ?? created;
  }

  private toggleFavoriteTrack(track: Track): FavoriteToggleResponse {
    const result = this.favoritesRepo.toggle(track);
    if (
      this.playerState.currentTrack &&
      isSameTrackId(this.playerState.currentTrack.identifier, track.identifier)
    ) {
      this.playerState.isFavorited = result.isFavorited;
      this.bumpStateVersion();
      this.emit('player:update', this.getPlayerState());
    }
    this.notifyLibraryUpdated('favorites');
    return result;
  }

  // --- Local music library (Android folder picked via the system picker) ---

  private async scanLocalFilesNative(
    force: boolean,
  ): Promise<{ files: LocalAudioFile[]; musicDir: string | null }> {
    if (isTauriDesktop()) {
      try {
        const internals = (
          window as unknown as {
            __TAURI_INTERNALS__?: {
              invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
            };
          }
        ).__TAURI_INTERNALS__;
        if (!internals?.invoke) return { files: [], musicDir: null };
        const dirPath = getAppSettings().musicDir || '';
        const res = await internals.invoke<{ files?: NativeLocalAudioFile[]; musicDir?: string }>(
          'scan_local_audio',
          { dirPath: dirPath || null },
        );
        const rawFiles = Array.isArray(res?.files) ? res.files : [];
        const files: LocalAudioFile[] = [];
        for (const raw of rawFiles) {
          const mapped = toLocalAudioFile(raw);
          if (mapped) files.push(mapped);
        }
        return { files, musicDir: typeof res?.musicDir === 'string' ? res.musicDir : null };
      } catch (err) {
        log.warn('Desktop Rust local music scan failed:', err);
        return { files: [], musicDir: null };
      }
    }
    if (!isNativeCapacitor()) return { files: [], musicDir: null };
    try {
      const res = await ReZeroNative.scanLocalFiles({ force });
      const rawFiles = Array.isArray(res?.files) ? res.files : [];
      const files: LocalAudioFile[] = [];
      for (const raw of rawFiles) {
        const mapped = toLocalAudioFile(raw);
        if (mapped) files.push(mapped);
      }
      return { files, musicDir: typeof res?.musicDir === 'string' ? res.musicDir : null };
    } catch (err) {
      log.warn('Local music scan failed:', err);
      return { files: [], musicDir: null };
    }
  }

  // --- Audio stream resolution (used by native proxy and /api/audio/*) ---

  private async resolveAudioForTarget(
    params: AudioStreamProxyParams,
    signal?: AbortSignal,
  ): Promise<{ target: StreamTarget; resolved: ResolvedAudioStream; prefer: PreferAudioFormat }> {
    const target = buildStreamTarget(params.identifier, params.uri, params.source);
    if (!target) {
      throw badRequest(
        'Provide a valid localPath, uri, or track identifier.',
        'INVALID_STREAM_TARGET',
      );
    }
    const prefer: PreferAudioFormat = params.prefer === 'aac' ? 'aac' : 'opus';
    const forceRefresh = params.refresh === '1' || params.refresh === 'true';
    const parsedDuration = params.durationMs ? Number.parseInt(params.durationMs, 10) : NaN;

    if (forceRefresh) {
      this.audioSourceService.evictStream(target.canonicalTarget, prefer);
    }

    const trackTarget = {
      identifier: target.canonicalTarget,
      uri: params.uri ?? null,
      source: target.resolvedSource ?? ('youtube' as SearchSource),
      title: params.title ?? '',
      author: params.author ?? '',
      durationMs: Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 0,
      isrc: params.isrc ?? null,
    };

    const resolved = await this.audioSourceService.resolveStream(
      trackTarget,
      {
        preferFormat: prefer,
        bypassCache: forceRefresh,
        forceRefreshVisitorData: forceRefresh,
      },
      signal,
    );
    return { target, resolved, prefer };
  }

  /** Called by the native loopback proxy to resolve a playable upstream URL for a stream request. */
  async resolveStreamForProxy(
    params: AudioStreamProxyParams,
    signal?: AbortSignal,
  ): Promise<ProxyResolvedStream> {
    // Local files on Android are streamed straight from the picked content URI by the
    // native proxy (it opens content:// URIs through ContentResolver).
    if (params.source === 'local' || params.localPath) {
      const localPath = (params.localPath ?? '').trim();
      if (!localPath) {
        throw badRequest(
          'Provide a valid localPath, uri, or track identifier.',
          'INVALID_STREAM_TARGET',
        );
      }
      const { mime, codec } = localAudioMimeInfo(localPath, params.title);
      return {
        url: localPath,
        userAgent: '',
        headers: null,
        contentType: mime,
        codec,
        bitrateKbps: null,
        sampleRate: null,
        itag: null,
        loudnessDb: null,
        contentLength: null,
        isHls: false,
        sourceProvider: 'local',
        expiresAt: null,
      };
    }
    let resolved: ResolvedAudioStream;
    try {
      const result = await this.resolveAudioForTarget(params, signal);
      resolved = result.resolved;
    } catch (err) {
      if (err instanceof EngineError) throw err;
      log.warn('Failed to resolve audio stream for proxy:', err);
      throw new EngineError(503, 'AUDIO_STREAM_RESOLVE_FAILED', 'Could not resolve direct audio stream.');
    }
    const meta = inferMetaFromResolvedStream(resolved);
    return {
      url: resolved.url,
      userAgent: resolved.userAgent || UPSTREAM_DEFAULT_UA,
      headers: resolved.headers ?? null,
      contentType: resolved.contentType || 'audio/webm',
      codec: meta.codec,
      bitrateKbps: meta.bitrateKbps,
      sampleRate: meta.sampleRate,
      itag: meta.itag,
      loudnessDb: meta.loudnessDb,
      contentLength: meta.contentLength,
      isHls: Boolean(resolved.isHls),
      sourceProvider: resolved.sourceProvider ?? null,
      expiresAt: typeof resolved.expiresAt === 'number' ? resolved.expiresAt : null,
    };
  }

  private async getAudioMeta(params: AudioStreamProxyParams): Promise<AudioMeta> {
    if (params.source === 'local' || params.localPath) {
      const localPath = (params.localPath ?? '').trim();
      if (!localPath) {
        throw badRequest(
          'Provide a valid localPath, uri, or track identifier.',
          'INVALID_STREAM_TARGET',
        );
      }
      const { codec } = localAudioMimeInfo(localPath, params.title);
      return {
        codec,
        bitrateKbps: null,
        sampleRate: null,
        itag: null,
        loudnessDb: null,
        contentLength: null,
      };
    }
    if (!params.uri && !params.identifier) {
      throw badRequest('Provide a valid localPath, uri, or track identifier.', 'INVALID_STREAM_TARGET');
    }
    // Check persistent offline storage first so Airplane Mode playback never hits the network.
    const offlineMeta = await this.getOfflineAudioMeta(params);
    if (offlineMeta) {
      return offlineMeta;
    }
    try {
      const { resolved } = await this.resolveAudioForTarget(params);
      return inferMetaFromResolvedStream(resolved);
    } catch (err) {
      if (err instanceof EngineError) throw err;
      log.warn('Failed to resolve audio metadata:', err);
      throw new EngineError(503, 'AUDIO_STREAM_RESOLVE_FAILED', 'Could not resolve audio stream metadata.');
    }
  }

  private getOfflineProxyBase(): string {
    const base = getMobileFetchProxyBase();
    if (base) return base;
    if (typeof window !== 'undefined' && window.location?.origin) {
      return window.location.origin;
    }
    return '';
  }

  private mapOfflineRecordToCachedTrack(raw: Record<string, unknown>): CachedTrackEntry | null {
    const trackObj = (raw.track && typeof raw.track === 'object'
      ? (raw.track as Record<string, unknown>)
      : raw) as Record<string, unknown>;
    const identifier = typeof trackObj.identifier === 'string' ? trackObj.identifier : '';
    const cacheKey = typeof raw.cacheKey === 'string' ? raw.cacheKey : identifier;
    if (!identifier || !cacheKey) return null;

    const rawSource = typeof trackObj.source === 'string' ? trackObj.source : 'youtube';
    const source: SearchSource = VALID_SOURCES.has(rawSource as SearchSource)
      ? (rawSource as SearchSource)
      : 'youtube';
    const cachedAtMs = typeof raw.cachedAtMs === 'number' && Number.isFinite(raw.cachedAtMs)
      ? raw.cachedAtMs
      : Date.now();
    const lastAccessedAtMs =
      typeof raw.lastAccessedAtMs === 'number' && Number.isFinite(raw.lastAccessedAtMs)
        ? raw.lastAccessedAtMs
        : cachedAtMs;
    const offlineArtworkUrl =
      typeof raw.offlineArtworkUrl === 'string' && raw.offlineArtworkUrl.trim().length > 0
        ? raw.offlineArtworkUrl
        : null;
    const fallbackArtwork =
      typeof trackObj.artworkUrl === 'string' && trackObj.artworkUrl.trim().length > 0
        ? trackObj.artworkUrl
        : null;

    return {
      encoded: typeof trackObj.encoded === 'string' ? trackObj.encoded : '',
      identifier,
      title: typeof trackObj.title === 'string' ? trackObj.title : 'Unknown Track',
      author: typeof trackObj.author === 'string' ? trackObj.author : 'Unknown Artist',
      durationMs:
        typeof trackObj.durationMs === 'number' && Number.isFinite(trackObj.durationMs)
          ? Math.max(0, Math.round(trackObj.durationMs))
          : 0,
      isStream: false,
      isSeekable: true,
      uri: typeof trackObj.uri === 'string' ? trackObj.uri : null,
      artworkUrl: offlineArtworkUrl ?? fallbackArtwork,
      source,
      isrc: typeof trackObj.isrc === 'string' ? trackObj.isrc : null,
      requester: null,
      cacheKey,
      sizeBytes:
        typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes)
          ? Math.max(0, Math.round(raw.sizeBytes))
          : 0,
      cachedAt: new Date(cachedAtMs).toISOString(),
      lastAccessedAt: new Date(lastAccessedAtMs).toISOString(),
      codec: typeof raw.codec === 'string' ? raw.codec : null,
    };
  }

  private async getOfflineAudioMeta(params: AudioStreamProxyParams): Promise<AudioMeta | null> {
    const base = this.getOfflineProxyBase();
    if (!base) return null;
    try {
      const qs = new URLSearchParams();
      if (params.identifier) qs.set('identifier', params.identifier);
      if (params.uri) qs.set('uri', params.uri);
      const res = await fetch(`${base}/api/offline/meta?${qs.toString()}`);
      if (!res.ok) return null;
      const data = (await res.json()) as {
        found?: boolean;
        codec?: string | null;
        bitrateKbps?: number | null;
        sampleRate?: number | null;
        itag?: number | null;
        loudnessDb?: number | null;
        contentLength?: number | null;
      };
      if (!data?.found) return null;
      return {
        codec: data.codec ?? null,
        bitrateKbps: typeof data.bitrateKbps === 'number' ? data.bitrateKbps : null,
        sampleRate: typeof data.sampleRate === 'number' ? data.sampleRate : null,
        itag: typeof data.itag === 'number' ? data.itag : null,
        loudnessDb: typeof data.loudnessDb === 'number' ? data.loudnessDb : null,
        contentLength: typeof data.contentLength === 'number' ? data.contentLength : null,
      };
    } catch {
      return null;
    }
  }

  private async listOfflineTracks(): Promise<{ tracks: CachedTrackEntry[]; totalBytes: number }> {
    const base = this.getOfflineProxyBase();
    if (!base) return { tracks: [], totalBytes: 0 };
    try {
      const res = await fetch(`${base}/api/offline/tracks`, { cache: 'no-store' });
      if (!res.ok) return { tracks: [], totalBytes: 0 };
      const data = (await res.json()) as { tracks?: unknown[]; totalBytes?: number };
      const tracks: CachedTrackEntry[] = [];
      if (Array.isArray(data.tracks)) {
        for (const item of data.tracks) {
          if (item && typeof item === 'object') {
            const mapped = this.mapOfflineRecordToCachedTrack(item as Record<string, unknown>);
            if (mapped) tracks.push(mapped);
          }
        }
      }
      const totalBytes =
        typeof data.totalBytes === 'number' && Number.isFinite(data.totalBytes)
          ? data.totalBytes
          : tracks.reduce((sum, t) => sum + t.sizeBytes, 0);
      return { tracks, totalBytes };
    } catch {
      return { tracks: [], totalBytes: 0 };
    }
  }

  private async downloadTrackOffline(track: Track): Promise<CachedTrackEntry> {
    if (!track || (!track.identifier && !track.uri)) {
      throw badRequest('Provide a valid track to download.', 'INVALID_OFFLINE_TRACK');
    }
    if (track.source === 'local' || track.localPath) {
      throw badRequest('Local files are already stored on this device.', 'OFFLINE_LOCAL_TRACK');
    }
    if (track.isStream) {
      throw badRequest('Live streams cannot be downloaded for offline playback.', 'OFFLINE_STREAM_UNSUPPORTED');
    }
    const base = this.getOfflineProxyBase();
    if (!base) {
      throw new EngineError(503, 'OFFLINE_PROXY_UNAVAILABLE', 'Offline storage engine is not ready.');
    }
    const params: Record<string, string> = { prefer: 'opus' };
    if (track.identifier) params.identifier = track.identifier;
    if (track.uri) params.uri = track.uri;
    if (track.title) params.title = track.title.slice(0, 140);
    if (track.author) params.author = track.author.slice(0, 100);
    if (track.durationMs > 0) params.durationMs = String(Math.round(track.durationMs));
    if (track.source) params.source = track.source;
    if (track.isrc) params.isrc = track.isrc;

    const res = await fetch(`${base}/api/offline/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track, params }),
    });
    const raw = (await res.json().catch(() => null)) as
      | (Record<string, unknown> & { error?: { code?: string; message?: string } })
      | null;
    if (!res.ok || !raw || raw.error) {
      throw new EngineError(
        res.status || 502,
        raw?.error?.code || 'OFFLINE_DOWNLOAD_FAILED',
        raw?.error?.message || `Download failed (HTTP ${res.status})`,
      );
    }
    const mapped = this.mapOfflineRecordToCachedTrack(raw);
    if (!mapped) {
      throw new EngineError(500, 'OFFLINE_DOWNLOAD_FAILED', 'Invalid offline track metadata returned.');
    }
    return mapped;
  }

  private async deleteOfflineTrack(key: string): Promise<DeleteResponse> {
    const base = this.getOfflineProxyBase();
    if (!base) {
      throw new EngineError(503, 'OFFLINE_PROXY_UNAVAILABLE', 'Offline storage engine is not ready.');
    }
    const res = await fetch(`${base}/api/offline/tracks/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      throw new EngineError(res.status, 'OFFLINE_DELETE_FAILED', 'Could not delete offline track.');
    }
    return { deleted: true };
  }

  private async clearOfflineTracks(): Promise<DeleteResponse> {
    const base = this.getOfflineProxyBase();
    if (!base) {
      throw new EngineError(503, 'OFFLINE_PROXY_UNAVAILABLE', 'Offline storage engine is not ready.');
    }
    const res = await fetch(`${base}/api/offline/tracks`, { method: 'DELETE' });
    if (!res.ok) {
      throw new EngineError(res.status, 'OFFLINE_CLEAR_FAILED', 'Could not clear offline downloads.');
    }
    return { deleted: true };
  }

  private async getCacheStats(): Promise<MediaCacheStats> {
    const maxCacheSizeGb = getAppSettings().maxCacheSizeGb;
    const maxCacheSizeBytes =
      maxCacheSizeGb === null ? null : Math.round(maxCacheSizeGb * 1024 * 1024 * 1024);
    const { tracks, totalBytes } = await this.listOfflineTracks();
    return {
      cacheDir: 'internal://offline-songs',
      totalUsedBytes: totalBytes,
      yourMusicBytes: totalBytes,
      cacheBytes: totalBytes,
      audioCacheBytes: totalBytes,
      artworkCacheBytes: 0,
      lyricsCacheBytes: 0,
      freeDiskBytes: 0,
      totalDiskBytes: 0,
      maxCacheSizeGb,
      maxCacheSizeBytes,
      cachedTrackCount: tracks.length,
      localTrackCount: 0,
    };
  }

  private getRemoteStatus(): RemoteStatus {
    return {
      enabled: false,
      lanIp: null,
      lanUrl: null,
      pairCode: null,
      pairUrl: null,
      qrDataUrl: null,
      connectedClients: 0,
    };
  }

  private getDiagnosticsSnapshot(): DiagnosticsSnapshot {
    const perf = (globalThis as unknown as { performance?: { memory?: { usedJSHeapSize?: number } } })
      .performance;
    const used = perf?.memory?.usedJSHeapSize;
    const memoryMb = typeof used === 'number' && Number.isFinite(used) ? Math.round(used / (1024 * 1024)) : 0;
    return {
      uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)),
      audioEngine: this.audioSourceService.getStatus(),
      trackTitle: this.playerState.currentTrack?.title ?? null,
      streamCodec: this.playerState.streamCodec ?? null,
      streamBitrateKbps: this.playerState.streamBitrateKbps ?? null,
      stateVersion: this.stateVersion,
      memoryMb,
      cacheStats: {
        lyricsCount: this.lyricsService.getCacheSize(),
        searchCount: this.getSearchCacheCount(),
        paletteCount: 0,
        artworkCount: 0,
        totalBytes: 0,
      },
      recentLogs: getRecentLogs(),
    };
  }

  private logClientDiagnostic(raw: unknown): { ok: true } {
    const event: ClientDiagnosticEvent = parseOrThrow(ClientDiagnosticEventSchema, raw ?? {});
    const details: Record<string, unknown> = { stage: event.stage };
    if (event.playbackSessionId !== undefined) details.playbackSessionId = event.playbackSessionId;
    if (event.httpStatus !== undefined) details.httpStatus = event.httpStatus;
    if (event.mediaErrorCode !== undefined) details.mediaErrorCode = event.mediaErrorCode;
    if (event.codec !== undefined) details.codec = event.codec;
    if (event.sampleRate !== undefined) details.sampleRate = event.sampleRate;
    if (event.positionMs !== undefined) details.positionMs = event.positionMs;
    if (event.bufferedRanges !== undefined) details.bufferedRanges = event.bufferedRanges;
    if (event.trackId !== undefined) details.trackId = event.trackId;
    if (event.attempt !== undefined) details.attempt = event.attempt;
    clientAudioLog[event.level](`[${event.stage}] ${event.message}`, details);
    return { ok: true };
  }

  // --- HTTP-like dispatch ---

  async request(options: EngineRequestOptions): Promise<unknown> {
    const { method, endpoint, body, signal } = options;
    let pathname = endpoint;
    let inlineQuery: Record<string, string> = {};
    const qIndex = endpoint.indexOf('?');
    if (qIndex >= 0) {
      pathname = endpoint.slice(0, qIndex);
      const sp = new URLSearchParams(endpoint.slice(qIndex + 1));
      sp.forEach((value, key) => {
        inlineQuery[key] = value;
      });
    }
    if (!pathname.startsWith('/')) pathname = `/${pathname}`;
    const params: Record<string, string> = {
      ...inlineQuery,
      ...toQueryStringRecord(options.query),
    };
    return this.dispatch(method.toUpperCase(), pathname, params, body, signal);
  }

  private async dispatch(
    method: string,
    pathname: string,
    query: Record<string, string>,
    rawBody: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const body = rawBody ?? {};

    // --- Health & settings ---
    if (method === 'GET' && pathname === '/api/health') {
      const audioEngine = this.audioSourceService.getStatus();
      const health: HealthStatus = {
        ok: true,
        service: 'kaijin',
        version: '2.0.0-mobile',
        engineReady: this.isAudioEngineReady(),
        audioEngine,
        authenticated: true,
      };
      return health;
    }
    if (method === 'GET' && pathname === '/api/settings') {
      return this.getSettings();
    }
    if (method === 'PATCH' && pathname === '/api/settings') {
      return this.patchSettings(body);
    }

    // --- Player & DSP ---
    if (method === 'GET' && pathname === '/api/player') {
      const snap: PlayerSnapshotResponse = {
        player: this.getPlayerState(),
        queue: this.getQueueState(),
      };
      return snap;
    }
    if (method === 'POST' && (pathname === '/api/player/toggle' || pathname === '/api/player/pause' || pathname === '/api/player/resume')) {
      this.emitRemoteCommand({ action: 'toggle' });
      return this.getPlayerState();
    }
    if (method === 'POST' && pathname === '/api/player/replay') {
      this.playerState.positionMs = 0;
      this.emitRemoteCommand({ action: 'seek', positionMs: 0 });
      return this.getPlayerState();
    }
    if (method === 'POST' && pathname === '/api/player/stop') {
      this.emitRemoteCommand({ action: 'stop' });
      return this.getPlayerState();
    }
    if (method === 'POST' && pathname === '/api/player/previous') {
      this.emitRemoteCommand({ action: 'previous' });
      return this.getPlayerState();
    }
    if (method === 'POST' && pathname === '/api/player/skip') {
      parseOrThrow(PlayerSkipRequestSchema, body);
      this.emitRemoteCommand({ action: 'skip' });
      return this.getPlayerState();
    }
    if (method === 'POST' && pathname === '/api/player/seek') {
      const b: PlayerSeekRequest = parseOrThrow(PlayerSeekRequestSchema, body);
      const pos = Math.max(0, Math.round(b.positionMs));
      this.playerState.positionMs = pos;
      this.emitRemoteCommand({ action: 'seek', positionMs: pos });
      return this.getPlayerState();
    }
    if (method === 'POST' && pathname === '/api/player/volume') {
      const b: PlayerVolumeRequest = parseOrThrow(PlayerVolumeRequestSchema, body);
      const volume = clampVolume(b.volume);
      this.playerState.volume = volume;
      this.emitRemoteCommand({ action: 'volume', volume });
      return this.getPlayerState();
    }
    if (method === 'POST' && pathname === '/api/player/loop') {
      const b: PlayerLoopRequest = parseOrThrow(PlayerLoopRequestSchema, body);
      this.playerState.loop = b.mode;
      this.emitRemoteCommand({ action: 'loop' });
      return this.getPlayerState();
    }
    if (method === 'POST' && pathname === '/api/player/shuffle') {
      this.emitRemoteCommand({ action: 'shuffle' });
      return this.getQueueState();
    }
    if (method === 'POST' && pathname === '/api/player/autoplay') {
      const b: PlayerToggleFeatureRequest = parseOrThrow(PlayerToggleFeatureRequestSchema, body);
      this.playerState.autoplay = b.enabled;
      return this.getPlayerState();
    }
    if (method === 'POST' && pathname === '/api/player/eq') {
      const b: PlayerEqRequest = parseOrThrow(PlayerEqRequestSchema, body);
      const filters = this.setEq({ preset: b.preset, bands: b.bands });
      return this.applyFilters(filters);
    }
    if (method === 'GET' && pathname === '/api/player/eq/presets') {
      const res: EqPresetsResponse = { presets: this.eqRepo.list() };
      return res;
    }
    if (method === 'POST' && pathname === '/api/player/eq/presets') {
      const b: CreateEqPresetRequest = parseOrThrow(CreateEqPresetRequestSchema, body);
      const saved: EqPresetRecord = this.eqRepo.save(b.name, b.bands);
      return saved;
    }
    const eqPresetDeleteMatch = /^\/api\/player\/eq\/presets\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && eqPresetDeleteMatch) {
      const name = safeDecode(eqPresetDeleteMatch[1] ?? '');
      const deleted = this.eqRepo.delete(name);
      if (!deleted) {
        throw notFound(`EQ preset "${name}" not found`, 'EQ_PRESET_NOT_FOUND');
      }
      const res: DeleteResponse = { deleted: true };
      return res;
    }
    if (method === 'POST' && pathname === '/api/player/filter') {
      const b: PlayerFilterRequest = parseOrThrow(PlayerFilterRequestSchema, body);
      const filters = this.setFilterPreset(b.preset, b.enabled);
      return this.applyFilters(filters);
    }
    if (method === 'POST' && pathname === '/api/player/timescale') {
      const b: PlayerTimescaleRequest = parseOrThrow(PlayerTimescaleRequestSchema, body);
      const filters = this.setTimescale({ speed: b.speed, pitch: b.pitch, rate: b.rate });
      return this.applyFilters(filters);
    }

    // --- Session ---
    if (method === 'GET' && pathname === '/api/session') {
      return this.sessionRepo.get();
    }
    if ((method === 'PUT' || method === 'POST') && pathname === '/api/session') {
      const session: PlaybackSession = parseOrThrow(PlaybackSessionSchema, body);
      this.sessionRepo.save(session);
      return { saved: true };
    }

    // --- Queue ---
    if (method === 'GET' && pathname === '/api/queue') {
      return this.getQueueState();
    }
    if (method === 'POST' && pathname === '/api/queue/play') {
      const b: QueuePlayRequest = parseOrThrow(QueuePlayRequestSchema, body);
      if (b.query) {
        return this.playQuery({
          query: b.query,
          source: b.source,
          mode: b.mode ?? 'end',
        });
      }
      const tracks = b.tracks ?? (b.track ? [b.track] : []);
      if (tracks.length === 0) {
        throw badRequest('Provide either query, track, or tracks to play', 'MISSING_PLAY_TARGET');
      }
      const res: QueuePlayResponse = this.playTracks({ tracks, mode: b.mode ?? 'end' });
      return res;
    }
    if (method === 'POST' && pathname === '/api/queue/jump') {
      const b: QueueJumpRequest = parseOrThrow(QueueJumpRequestSchema, body);
      const idx = this.queueState.upcoming.findIndex((t) => t.queueItemId === b.queueItemId);
      if (idx === -1) throw notFound('Queue item not found', 'QUEUE_ITEM_NOT_FOUND');
      const target = this.queueState.upcoming[idx]!;
      this.emitRemoteCommand({ action: 'play', tracks: [target], mode: 'now' });
      return { player: this.getPlayerState(), queue: this.getQueueState() };
    }
    if (method === 'PATCH' && pathname === '/api/queue/move') {
      const b: QueueMoveRequest = parseOrThrow(QueueMoveRequestSchema, body);
      const upcoming = [...this.queueState.upcoming];
      if (b.fromIndex >= 0 && b.fromIndex < upcoming.length && b.toIndex >= 0 && b.toIndex < upcoming.length) {
        const [moved] = upcoming.splice(b.fromIndex, 1);
        if (moved) upcoming.splice(b.toIndex, 0, moved);
        this.queueState = {
          ...this.queueState,
          upcoming,
          totalDurationMs: upcoming.reduce((sum, t) => sum + (t.durationMs || 0), 0),
          stateVersion: this.queueState.stateVersion + 1,
        };
        this.emit('queue:update', this.getQueueState());
      }
      return this.getQueueState();
    }
    const queueItemMatch = /^\/api\/queue\/item\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && queueItemMatch) {
      const id = safeDecode(queueItemMatch[1] ?? '');
      const upcoming = this.queueState.upcoming.filter((t) => t.queueItemId !== id);
      this.queueState = {
        ...this.queueState,
        upcoming,
        totalDurationMs: upcoming.reduce((sum, t) => sum + (t.durationMs || 0), 0),
        stateVersion: this.queueState.stateVersion + 1,
      };
      this.emit('queue:update', this.getQueueState());
      return this.getQueueState();
    }
    if (method === 'DELETE' && pathname === '/api/queue') {
      this.queueState = {
        ...this.queueState,
        upcoming: [],
        totalDurationMs: 0,
        stateVersion: this.queueState.stateVersion + 1,
      };
      this.emit('queue:update', this.getQueueState());
      return this.getQueueState();
    }

    // --- Search & local files ---
    if (method === 'GET' && pathname === '/api/search') {
      const q = parseOrThrow(SearchQuerySchema, query);
      return this.search(q.q, q.source, q.limit ?? 15, signal);
    }
    if (method === 'GET' && pathname === '/api/search/instant') {
      const q = (query.q ?? '').trim();
      const parsedLimit = query.limit ? Number.parseInt(query.limit, 10) : 12;
      const limit = Number.isFinite(parsedLimit) ? parsedLimit : 12;
      return { tracks: this.searchInstantLocal(q, limit) };
    }
    if (method === 'GET' && pathname === '/api/local/files') {
      const parsedQuery = parseOrThrow(LocalFilesQuerySchema, { q: query.q });
      const { files, musicDir } = await this.scanLocalFilesNative(false);
      const q = (parsedQuery.q ?? '').trim().toLowerCase();
      const filtered = q
        ? files.filter((f) =>
            `${f.title} ${f.artist} ${f.album ?? ''} ${f.filename}`.toLowerCase().includes(q),
          )
        : files;
      const res: LocalFilesResponse = {
        files: filtered,
        musicDir: musicDir || this.getSettings().musicDir,
      };
      return res;
    }
    if (method === 'POST' && pathname === '/api/local/rescan') {
      const { files } = await this.scanLocalFilesNative(true);
      this.notifyLibraryUpdated('local');
      const res: LocalRescanResponse = { count: files.length, files };
      return res;
    }
    if (method === 'GET' && /^\/api\/local\/artwork\/[^/]+$/.test(pathname)) {
      throw notFound('No embedded artwork found for this file', 'ARTWORK_NOT_FOUND');
    }

    // --- History, stats, favorites ---
    if (method === 'GET' && pathname === '/api/history') {
      const q = parseOrThrow(HistoryQuerySchema, {
        limit: query.limit !== undefined ? Number(query.limit) : undefined,
        unique: query.unique,
      });
      const res: HistoryResponse = {
        items: this.historyRepo.listRecent({
          limit: q.limit ?? 30,
          unique: q.unique ?? true,
        }),
      };
      return res;
    }
    if (method === 'DELETE' && pathname === '/api/history') {
      const deletedCount = this.historyRepo.clearAll();
      this.discoveryService.clearCache();
      this.notifyLibraryUpdated('history');
      const res: ClearHistoryResponse = { cleared: true, deletedCount };
      return res;
    }
    if (method === 'GET' && pathname === '/api/stats') {
      const q = parseOrThrow(StatsQuerySchema, {
        topLimit: query.topLimit !== undefined ? Number(query.topLimit) : undefined,
      });
      const stats: ListeningStats = this.historyRepo.getStats(
        q.topLimit ?? 10,
        this.favoritesRepo.count(),
        this.playlistsRepo.listSummaries().length,
      );
      return stats;
    }
    if (method === 'POST' && pathname === '/api/history/commit') {
      const b: ListeningCommitRequest = parseOrThrow(ListeningCommitRequestSchema, body);
      const id = this.historyRepo.commitListeningSession(b);
      this.notifyLibraryUpdated('history');
      return { id, ok: true };
    }
    if (method === 'POST' && pathname === '/api/library/history/record') {
      const b: RecordHistoryBody = parseOrThrow(RecordHistoryBodySchema, body);
      const requesterOrigin = b.origin === 'autoplay' ? 'autoplay' : 're-zero';
      const track: Track = {
        ...b.track,
        requester: b.track.requester ?? {
          id: 're-zero-local',
          username: 'SpotiMobai',
          displayName: 'SpotiMobai',
          avatarUrl: null,
          origin: requesterOrigin,
        },
      };
      const id = this.historyRepo.recordPlay(null, track);
      this.notifyLibraryUpdated('history');
      return { id, recorded: true };
    }
    if (method === 'GET' && pathname === '/api/favorites') {
      const res: FavoritesResponse = { items: this.favoritesRepo.list() };
      return res;
    }
    if (method === 'POST' && pathname === '/api/favorites/toggle') {
      const b: FavoriteToggleRequest = parseOrThrow(FavoriteToggleRequestSchema, body);
      return this.toggleFavoriteTrack(b.track);
    }

    // --- Playlists ---
    if (method === 'GET' && pathname === '/api/playlists') {
      const res: PlaylistsResponse = { playlists: this.playlistsRepo.listSummaries() };
      return res;
    }
    if (method === 'POST' && pathname === '/api/playlists') {
      const b: CreatePlaylistRequest = parseOrThrow(CreatePlaylistRequestSchema, body);
      const created = this.playlistsRepo.create({
        name: b.name,
        description: b.description ?? null,
      });
      this.notifyLibraryUpdated('playlists');
      return created;
    }
    if (method === 'POST' && pathname === '/api/playlists/import') {
      const b: ImportPlaylistRequest = parseOrThrow(ImportPlaylistRequestSchema, body);
      return this.importPlaylist(b.url, b.name);
    }
    const playlistPlayMatch = /^\/api\/playlists\/([^/]+)\/play$/.exec(pathname);
    if (method === 'POST' && playlistPlayMatch) {
      const id = safeDecode(playlistPlayMatch[1] ?? '');
      const b = parseOrThrow(PlayPlaylistRequestSchema, body);
      const pl = this.playlistsRepo.getById(id);
      if (!pl) throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
      const tracks = b.shuffle ? [...pl.tracks].sort(() => Math.random() - 0.5) : pl.tracks;
      const res = this.playTracks({ tracks, mode: b.mode === 'append' ? 'end' : 'now' });
      return { player: res.player, queue: res.queue };
    }
    const playlistTracksMatch = /^\/api\/playlists\/([^/]+)\/tracks$/.exec(pathname);
    if (method === 'POST' && playlistTracksMatch) {
      const id = safeDecode(playlistTracksMatch[1] ?? '');
      const b: AddPlaylistTracksRequest = parseOrThrow(AddPlaylistTracksRequestSchema, body);
      const tracks = b.tracks ?? (b.track ? [b.track] : []);
      if (tracks.length === 0) {
        throw badRequest('Provide track or tracks to add', 'MISSING_TRACKS');
      }
      const updated = this.playlistsRepo.addTracks(id, tracks);
      if (!updated) throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
      this.notifyLibraryUpdated('playlists');
      return updated;
    }
    const playlistReorderMatch = /^\/api\/playlists\/([^/]+)\/tracks\/reorder$/.exec(pathname);
    if (method === 'PATCH' && playlistReorderMatch) {
      const id = safeDecode(playlistReorderMatch[1] ?? '');
      const b: ReorderPlaylistTracksRequest = parseOrThrow(ReorderPlaylistTracksRequestSchema, body);
      const updated = this.playlistsRepo.reorderTrack(id, b.fromIndex, b.toIndex);
      if (!updated) throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
      this.notifyLibraryUpdated('playlists');
      return updated;
    }
    const playlistTrackDeleteMatch = /^\/api\/playlists\/([^/]+)\/tracks\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && playlistTrackDeleteMatch) {
      const id = safeDecode(playlistTrackDeleteMatch[1] ?? '');
      const entryId = safeDecode(playlistTrackDeleteMatch[2] ?? '');
      const updated = this.playlistsRepo.removeTrack(id, entryId);
      if (!updated) throw notFound('Playlist or track entry not found', 'PLAYLIST_TRACK_NOT_FOUND');
      this.notifyLibraryUpdated('playlists');
      return updated;
    }
    const playlistMatch = /^\/api\/playlists\/([^/]+)$/.exec(pathname);
    if (playlistMatch) {
      const id = safeDecode(playlistMatch[1] ?? '');
      if (method === 'GET') {
        const pl = this.playlistsRepo.getById(id);
        if (!pl) throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
        return pl;
      }
      if (method === 'PATCH') {
        const b: UpdatePlaylistRequest = parseOrThrow(UpdatePlaylistRequestSchema, body);
        const updated: PlaylistSummary | null = this.playlistsRepo.update(id, {
          name: b.name,
          description: b.description,
        });
        if (!updated) throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
        this.notifyLibraryUpdated('playlists');
        return updated;
      }
      if (method === 'DELETE') {
        const deleted = this.playlistsRepo.delete(id);
        if (!deleted) throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
        this.notifyLibraryUpdated('playlists');
        const res: DeleteResponse = { deleted: true };
        return res;
      }
    }

    // --- Lyrics ---
    if (method === 'GET' && pathname === '/api/lyrics') {
      const q = parseOrThrow(LyricsQuerySchema, {
        title: query.title,
        artist: query.artist,
        durationMs: query.durationMs !== undefined ? Number(query.durationMs) : undefined,
      });
      const result: LyricsResponse = q.title
        ? await this.lyricsService.fetchLyrics({
            title: q.title,
            artist: q.artist,
            durationMs: q.durationMs,
          })
        : this.getPlayerState().currentTrack
          ? await this.lyricsService.fetchLyrics({
              title: this.getPlayerState().currentTrack!.title,
              artist: this.getPlayerState().currentTrack!.author,
              durationMs: this.getPlayerState().currentTrack!.durationMs,
            })
          : null;
      return result;
    }

    // --- Discovery & artists ---
    if (method === 'GET' && pathname === '/api/discovery/home') {
      const home: DiscoveryHomeResponse = await this.discoveryService.getHomeDiscovery();
      return home;
    }
    if (method === 'POST' && pathname === '/api/discovery/daily-mix/refresh') {
      const mix: DailyMix = await this.discoveryService.getDailyMix(true);
      return mix;
    }
    if (method === 'POST' && pathname === '/api/discovery/daily-mix/play') {
      const mode =
        body && typeof body === 'object' && 'mode' in body
          ? (body as { mode?: 'now' | 'next' | 'end' }).mode
          : undefined;
      const mix = await this.discoveryService.getDailyMix(false);
      if (mix.tracks.length === 0) {
        throw badRequest('Daily Mix is empty — play or favorite a few tracks first.', 'DAILY_MIX_EMPTY');
      }
      const res = this.playTracks({ tracks: mix.tracks, mode: mode ?? 'now' });
      return { ...res, dailyMix: mix };
    }
    if (method === 'POST' && pathname === '/api/discovery/related') {
      const b: RelatedTracksRequest = parseOrThrow(RelatedTracksRequestSchema, body);
      const tracks = await this.discoveryService.getRelatedTracks(
        b.track,
        b.excludeIds ?? [],
        b.limit ?? 6,
      );
      const res: RelatedTracksResponse = { tracks };
      return res;
    }
    if (method === 'POST' && pathname === '/api/discovery/dismiss') {
      const trackIdentifier =
        body && typeof body === 'object' ? (body as { trackIdentifier?: unknown }).trackIdentifier : undefined;
      if (typeof trackIdentifier !== 'string' || trackIdentifier.trim().length === 0) {
        throw new EngineError(400, 'VALIDATION_ERROR', 'Request validation failed');
      }
      this.discoveryService.dismissTrack(trackIdentifier);
      this.notifyLibraryUpdated('history');
      return { dismissed: true };
    }
    const artistMatch = /^\/api\/artists\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && artistMatch) {
      const name = safeDecode(artistMatch[1] ?? '').trim();
      if (!name) throw badRequest('Artist name is required', 'MISSING_ARTIST_NAME');
      const forceRefresh = query.refresh === 'true' || query.refresh === '1';
      const browseId = query.browseId?.trim() || null;
      const profile: ArtistProfile = await this.artistProfileService.getArtistProfile(
        name,
        forceRefresh,
        browseId,
      );
      return profile;
    }

    // --- Audio source meta / prefetch ---
    if (method === 'POST' && pathname === '/api/audio/prefetch') {
      const b = (body ?? {}) as {
        track?: Partial<Track> & { prefer?: string };
        tracks?: Array<Partial<Track> & { prefer?: string }>;
      };
      const list = b.track ? [b.track] : Array.isArray(b.tracks) ? b.tracks.slice(0, 4) : [];
      let queued = 0;
      for (const item of list) {
        if (item.localPath || item.source === 'local') continue;
        const target = buildStreamTarget(item.identifier ?? undefined, item.uri ?? undefined, item.source);
        if (!target) continue;
        const prefer: PreferAudioFormat = item.prefer === 'aac' ? 'aac' : 'opus';
        this.audioSourceService.preResolve(
          {
            identifier: item.identifier || target.canonicalTarget,
            uri: item.uri ?? null,
            source: target.resolvedSource ?? 'youtube',
            title: item.title ?? '',
            author: item.author ?? '',
            durationMs: item.durationMs ?? 0,
            isrc: item.isrc ?? null,
          },
          prefer,
        );
        queued += 1;
      }
      return { queued };
    }
    if (method === 'GET' && pathname === '/api/audio/meta') {
      return this.getAudioMeta(query);
    }

    // --- Sources ---
    if (method === 'GET' && pathname === '/api/sources/status') {
      return this.audioSourceService.getStatus();
    }
    if (method === 'POST' && pathname === '/api/sources/ytdlp/check') {
      const res: YtDlpCheckUpdateResponse = await this.audioSourceService.checkYtDlpUpdate();
      return res;
    }
    if (method === 'POST' && pathname === '/api/sources/ytdlp/update') {
      const res: YtDlpUpdateResponse = await this.audioSourceService.updateYtDlp();
      this.emit('settings:update', this.getSettings());
      return res;
    }
    if (method === 'GET' && pathname === '/api/sources/spotify') {
      const res: SpotifyCredentialsResponse = this.audioSourceService.getSpotifyStatus();
      return res;
    }
    if (method === 'POST' && pathname === '/api/sources/spotify') {
      const b: SpotifyCredentialsRequest = parseOrThrow(SpotifyCredentialsRequestSchema, body);
      const res: SpotifyCredentialsResponse = this.audioSourceService.updateSpotifyCredentials({
        clientId: b.clientId,
        clientSecret: b.clientSecret,
        clear: b.clear,
      });
      this.clearSearchCache();
      this.emit('settings:update', this.getSettings());
      return res;
    }
    if (method === 'DELETE' && pathname === '/api/sources/spotify') {
      const res: SpotifyCredentialsResponse = this.audioSourceService.updateSpotifyCredentials({
        clear: true,
      });
      this.clearSearchCache();
      this.emit('settings:update', this.getSettings());
      return res;
    }

    // --- Media cache & offline downloads ---
    if (method === 'GET' && pathname === '/api/cache/stats') {
      return this.getCacheStats();
    }
    if (method === 'GET' && pathname === '/api/cache/tracks') {
      const { tracks } = await this.listOfflineTracks();
      const res: CachedTracksResponse = { tracks };
      return res;
    }
    if (method === 'POST' && pathname === '/api/offline/download') {
      const b = (body ?? {}) as { track?: Track };
      if (!b.track) {
        throw badRequest('Track payload is required for offline download.', 'INVALID_OFFLINE_TRACK');
      }
      return this.downloadTrackOffline(b.track);
    }
    const offlineDeleteMatch = /^\/api\/offline\/tracks\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && offlineDeleteMatch) {
      const key = safeDecode(offlineDeleteMatch[1] ?? '');
      return this.deleteOfflineTrack(key);
    }
    if (method === 'DELETE' && pathname === '/api/offline/tracks') {
      return this.clearOfflineTracks();
    }
    if (method === 'PATCH' && pathname === '/api/cache/config') {
      const b: PatchCacheConfigRequest = parseOrThrow(PatchCacheConfigRequestSchema, body);
      patchAppSettings({ maxCacheSizeGb: b.maxCacheSizeGb });
      return this.getCacheStats();
    }
    if (method === 'DELETE' && pathname === '/api/cache') {
      this.clearSearchCache();
      this.emit('settings:update', this.getSettings());
      return this.getCacheStats();
    }

    // --- Diagnostics ---
    if (method === 'GET' && pathname === '/api/diagnostics') {
      return this.getDiagnosticsSnapshot();
    }
    if (method === 'POST' && pathname === '/api/diagnostics/client-event') {
      return this.logClientDiagnostic(body);
    }

    // --- LAN remote (unsupported on Android; always disabled) ---
    if (method === 'GET' && pathname === '/api/remote/status') {
      return this.getRemoteStatus();
    }
    if (method === 'POST' && (pathname === '/api/remote/toggle' || pathname === '/api/remote/regenerate')) {
      const status = this.getRemoteStatus();
      this.emit('remote:status', status);
      return status;
    }

    throw notFound(`Route not found: ${method} ${pathname}`, 'NOT_FOUND');
  }
}

export const mobileEngine = new MobileEngine();
