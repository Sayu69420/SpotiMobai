import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  parseCanonicalTrackId,
  toCanonicalTrackId,
  type AudioEngineState,
  type AudioEngineStatus,
  type SearchFilterSource,
  type SearchResult,
  type SearchSource,
  type SpotifyCredentialsResponse,
  type Track,
  type YtDlpCheckUpdateResponse,
  type YtDlpUpdateResponse,
} from '@kaijin-re-zero/shared';
import type { DbClient } from '../db/client.js';
import type { SettingsRepository } from '../db/repositories/settingsRepo.js';
import { extractYoutubeVideoId } from '../services/fastYoutubeService.js';
import type { LocalMusicService } from '../services/localMusicService.js';
import { createLogger } from '../utils/logger.js';
import {
  isSoundCloudUrlString,
  SoundCloudProvider,
} from './providers/soundcloudProvider.js';
import {
  isSpotifyUrlString,
  SpotifyProvider,
} from './providers/spotifyProvider.js';
import {
  isYoutubeUrlString,
  YoutubeProvider,
} from './providers/youtubeProvider.js';
import {
  computeSafeStreamExpiry,
  type ArtistRemoteData,
  type PreferAudioFormat,
  type ProviderUrlResolution,
  type ResolvedAudioStream,
  type ResolveStreamOptions,
} from './types.js';
import { YtDlpManager } from './ytDlpManager.js';

const log = createLogger('audio:source-service');

const MAX_MEM_STREAM_CACHE = 200;
const ALL_SEARCH_PROVIDER_TIMEOUT_MS = 2500;
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DIRECT_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};

export interface AudioSourceServiceEvents {
  statusChange: [status: AudioEngineStatus];
}

export interface AudioSourceServiceOptions {
  userDataDir?: string;
  resourcesDir?: string;
  repoRoot?: string;
  dbClient?: DbClient;
  settingsRepo?: SettingsRepository;
  localMusicService?: LocalMusicService;
  ytDlpManager?: YtDlpManager;
  youtubeProvider?: YoutubeProvider;
  soundcloudProvider?: SoundCloudProvider;
  spotifyProvider?: SpotifyProvider;
  allSearchTimeoutMs?: number;
}

function isHttpOrSpotifyUrl(input: string): boolean {
  const trimmed = input.trim();
  return /^https?:\/\//i.test(trimmed) || /^spotify:(?:track|album|playlist|artist):/i.test(trimmed);
}

function isDirectAudioUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
      return true;
    }
    const ext = path.extname(parsed.pathname).toLowerCase();
    return Boolean(ext && DIRECT_MIME_BY_EXT[ext]);
  } catch {
    return false;
  }
}

function inferDirectMime(url: string): string {
  try {
    const parsed = new URL(url);
    const mime = parsed.searchParams.get('mime');
    if (mime && mime.startsWith('audio/')) return mime;
    const ext = path.extname(parsed.pathname).toLowerCase();
    if (ext && DIRECT_MIME_BY_EXT[ext]) return DIRECT_MIME_BY_EXT[ext];
  } catch {
    // Ignore
  }
  return 'audio/webm';
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    reason.name = 'AbortError';
    return reason;
  }
  const err = new Error(typeof reason === 'string' ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function interleaveTracks(buckets: Track[][], limit: number): Track[] {
  const out: Track[] = [];
  const seen = new Set<string>();
  const cursors = buckets.map(() => 0);
  // Weight YT Music first (2 tracks per round), then 1 SoundCloud, then 1 Spotify
  const weights = [2, 1, 1];

  while (out.length < limit) {
    let progressed = false;
    for (let b = 0; b < buckets.length && out.length < limit; b += 1) {
      const bucket = buckets[b];
      const count = weights[b] ?? 1;
      let taken = 0;
      while (cursors[b] < bucket.length && taken < count && out.length < limit) {
        const track = bucket[cursors[b]];
        cursors[b] += 1;
        if (!track.identifier || seen.has(track.identifier)) continue;
        seen.add(track.identifier);
        out.push(track);
        taken += 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  return out;
}

/**
 * Unified in-process multi-source audio engine orchestrating:
 * - YouTube & YouTube Music (`youtubei.js` v18.3+)
 * - SoundCloud (public API v2 + auto-refreshing `client_id` + `yt-dlp` fallback)
 * - Spotify (zero-config public URL resolution + optional OAuth search + ISRC/duration YT Music mirror)
 * - Resilient bundled/self-updating `yt-dlp.exe` failover
 * - Monotonic pre-resolve cancellation & strict `expire - 15m` in-memory URL caching (never persisted to SQLite)
 */
export class AudioSourceService extends EventEmitter<AudioSourceServiceEvents> {
  public readonly ytDlpManager: YtDlpManager;
  public readonly youtubeProvider: YoutubeProvider;
  public readonly soundcloudProvider: SoundCloudProvider;
  public readonly spotifyProvider: SpotifyProvider;

  private readonly localMusicService?: LocalMusicService;
  private readonly allSearchTimeoutMs: number;

  private readonly streamCache = new Map<string, ResolvedAudioStream>();
  private readonly inFlightResolves = new Map<string, Promise<ResolvedAudioStream>>();
  private readonly activeAbortControllers = new Set<AbortController>();

  private preResolveAbort: AbortController | null = null;
  private preResolveGeneration = 0;
  private proxyPort: number | null = null;
  private initialized = false;
  private initializing = false;
  private shuttingDown = false;

  constructor(options: AudioSourceServiceOptions = {}) {
    super();
    this.localMusicService = options.localMusicService;
    this.allSearchTimeoutMs = options.allSearchTimeoutMs ?? ALL_SEARCH_PROVIDER_TIMEOUT_MS;

    const innertubeCacheDir = options.userDataDir
      ? path.join(options.userDataDir, 'cache', 'innertube')
      : undefined;
    const soundcloudCachePath = options.userDataDir
      ? path.join(options.userDataDir, 'cache', 'soundcloud-client.json')
      : undefined;

    this.ytDlpManager =
      options.ytDlpManager ??
      new YtDlpManager({
        userDataDir: options.userDataDir,
        resourcesDir: options.resourcesDir,
        repoRoot: options.repoRoot,
      });

    this.youtubeProvider =
      options.youtubeProvider ??
      new YoutubeProvider({
        cacheDir: innertubeCacheDir,
      });

    this.soundcloudProvider =
      options.soundcloudProvider ??
      new SoundCloudProvider({
        cacheFilePath: soundcloudCachePath,
        ytDlpManager: this.ytDlpManager,
      });

    this.spotifyProvider =
      options.spotifyProvider ??
      new SpotifyProvider({
        dbClient: options.dbClient,
        settingsRepo: options.settingsRepo,
      });
  }

  setProxyPort(port: number | null): void {
    this.proxyPort = port && port > 0 ? port : null;
    this.emit('statusChange', this.getStatus());
  }

  /**
   * Initializes primary `youtubei.js` session and verifies bundled/user `yt-dlp.exe` presence in parallel.
   * Bounded by `timeoutMs` so offline startups finish cleanly without hanging, and probes `yt-dlp --version`
   * asynchronously when not yet mtime-cached so cold startup stays well under 1 second.
   */
  async init(timeoutMs = 3500): Promise<AudioEngineStatus> {
    if (this.shuttingDown) return this.getStatus();
    this.initializing = true;
    this.emit('statusChange', this.getStatus());

    // Fast synchronous binary presence check (<1ms)
    this.ytDlpManager.resolveBinary();

    await Promise.allSettled([this.youtubeProvider.init(timeoutMs)]);

    // Warm yt-dlp version metadata asynchronously without blocking startup (only when not mtime-cached).
    // SoundCloud client_id is loaded synchronously from disk cache when present and discovered lazily
    // on first SoundCloud request so cold startup stays low-CPU and low-memory.
    if (this.ytDlpManager.isAvailable() && !this.ytDlpManager.getCachedVersion() && !this.shuttingDown) {
      const tracked = this.createTrackedAbort();
      void this.ytDlpManager
        .getVersion(tracked.controller.signal)
        .then(() => {
          if (!this.shuttingDown) {
            this.emit('statusChange', this.getStatus());
          }
        })
        .catch(() => undefined)
        .finally(() => tracked.cleanup());
    }

    this.initializing = false;
    this.initialized = true;
    const status = this.getStatus();
    this.emit('statusChange', status);
    return status;
  }

  getStatus(): AudioEngineStatus {
    const ytDlpBin = this.ytDlpManager.resolveBinary();
    const innertubeReady = this.youtubeProvider.isReady();
    const ytDlpReady = ytDlpBin.path !== null;

    let state: AudioEngineState;
    if (this.initializing && !this.initialized) {
      state = 'initializing';
    } else if (innertubeReady) {
      state = 'ready';
    } else if (ytDlpReady) {
      state = this.initialized ? 'fallback' : 'initializing';
    } else {
      state = this.initialized ? 'offline' : 'initializing';
    }

    return {
      state,
      primaryEngine: 'youtubei',
      innertubeReady,
      ytDlpReady,
      ytDlpVersion: this.ytDlpManager.getCachedVersion(),
      ytDlpSource: ytDlpBin.source,
      ytDlpPath: ytDlpBin.path,
      soundcloudReady: this.soundcloudProvider.isReady(),
      spotifyMode: this.spotifyProvider.getMode(),
      proxyPort: this.proxyPort,
      activeYtDlpProcesses: this.ytDlpManager.getActiveProcessCount(),
    };
  }

  private createTrackedAbort(externalSignal?: AbortSignal): {
    controller: AbortController;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    this.activeAbortControllers.add(controller);

    const onExternalAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(externalSignal?.reason ?? makeAbortError('Caller aborted'));
      }
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    return {
      controller,
      cleanup: () => {
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
        this.activeAbortControllers.delete(controller);
      },
    };
  }

  // --- Search & URL Resolution ---

  async search(
    query: string,
    source: SearchFilterSource = 'all',
    limit = 15,
    signal?: AbortSignal,
  ): Promise<SearchResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { source, loadType: 'empty', tracks: [] };
    }

    const clamped = Math.max(1, Math.min(50, limit));

    // Direct URL or spotify: URI auto-detection regardless of active tab
    if (source === 'url' || isHttpOrSpotifyUrl(trimmed)) {
      const urlRes = await this.resolveUrl(trimmed, signal);
      return {
        source: urlRes.source,
        loadType: urlRes.loadType,
        playlistName: urlRes.playlistName,
        tracks: urlRes.tracks,
      };
    }

    if (source === 'local') {
      const files = this.localMusicService?.listFiles(trimmed).slice(0, clamped) ?? [];
      const tracks = files.map((f) => this.localMusicService!.toTrack(f));
      return {
        source: 'local',
        loadType: tracks.length > 0 ? 'search' : 'empty',
        tracks,
      };
    }

    const { controller, cleanup } = this.createTrackedAbort(signal);
    try {
      if (source === 'ytmusic' || source === 'youtube') {
        const tracks = await this.youtubeProvider.search(trimmed, source, clamped, controller.signal);
        return {
          source,
          loadType: tracks.length > 0 ? 'search' : 'empty',
          tracks,
        };
      }

      if (source === 'soundcloud') {
        const tracks = await this.soundcloudProvider.search(trimmed, clamped, controller.signal);
        return {
          source: 'soundcloud',
          loadType: tracks.length > 0 ? 'search' : 'empty',
          tracks,
        };
      }

      if (source === 'spotify') {
        const spRes = await this.spotifyProvider.search(trimmed, clamped, controller.signal);
        return {
          source: 'spotify',
          loadType: spRes.tracks.length > 0 ? 'search' : 'empty',
          tracks: spRes.tracks,
          needsSpotifyAuth: spRes.needsSpotifyAuth,
        };
      }

      if (source === 'bandcamp') {
        return { source: 'bandcamp', loadType: 'empty', tracks: [] };
      }

      // source === 'all': parallel fan-out across YT Music + SoundCloud + Spotify (when OAuth configured)
      // Each provider has an independent 2.5s timeout so fast results return immediately and no single
      // slow/failing source blocks search.
      const providerErrors: Record<string, string> = {};
      const perProviderLimit = Math.max(6, Math.min(15, Math.ceil(clamped * 0.75)));

      const runWithTimeout = async <T>(
        name: string,
        fn: (provSignal: AbortSignal) => Promise<T>,
        fallback: T,
      ): Promise<T> => {
        const provAbort = new AbortController();
        const timer = setTimeout(() => {
          provAbort.abort(new Error(`${name} search timed out after ${this.allSearchTimeoutMs}ms`));
        }, this.allSearchTimeoutMs);
        timer.unref();
        const onOuterAbort = () => provAbort.abort(controller.signal.reason);
        controller.signal.addEventListener('abort', onOuterAbort, { once: true });

        try {
          return await raceWithSignal(fn(provAbort.signal), provAbort.signal);
        } catch (err) {
          if (controller.signal.aborted) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          providerErrors[name] = msg;
          log.debug(`All-source search provider "${name}" skipped: ${msg}`);
          return fallback;
        } finally {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', onOuterAbort);
        }
      };

      const spotifyEnabled = this.spotifyProvider.isOAuthConfigured();
      const [ytTracks, scTracks, spTracks] = await Promise.all([
        runWithTimeout(
          'ytmusic',
          (s) => this.youtubeProvider.search(trimmed, 'ytmusic', perProviderLimit, s),
          [],
        ),
        runWithTimeout(
          'soundcloud',
          (s) => this.soundcloudProvider.search(trimmed, Math.min(8, perProviderLimit), s),
          [],
        ),
        spotifyEnabled
          ? runWithTimeout(
              'spotify',
              async (s) => (await this.spotifyProvider.search(trimmed, Math.min(8, perProviderLimit), s)).tracks,
              [],
            )
          : Promise.resolve<Track[]>([]),
      ]);

      const merged = interleaveTracks([ytTracks, scTracks, spTracks], clamped);
      return {
        source: 'all',
        loadType: merged.length > 0 ? 'search' : 'empty',
        tracks: merged,
        ...(Object.keys(providerErrors).length > 0 ? { providerErrors } : {}),
      };
    } finally {
      cleanup();
    }
  }

  async resolveUrl(url: string, signal?: AbortSignal): Promise<ProviderUrlResolution> {
    const trimmed = url.trim();
    if (!trimmed) {
      return { source: 'url', loadType: 'empty', playlistName: null, tracks: [] };
    }

    const { controller, cleanup } = this.createTrackedAbort(signal);
    try {
      if (isSpotifyUrlString(trimmed)) {
        return await this.spotifyProvider.resolveUrl(trimmed, controller.signal);
      }
      if (isSoundCloudUrlString(trimmed)) {
        return await this.soundcloudProvider.resolveUrl(trimmed, controller.signal);
      }
      if (isYoutubeUrlString(trimmed)) {
        return await this.youtubeProvider.resolveUrl(trimmed, controller.signal);
      }

      // Direct audio file URL
      if (isDirectAudioUrl(trimmed)) {
        const title = path.basename(new URL(trimmed).pathname) || 'Direct Audio';
        return {
          source: 'url',
          loadType: 'track',
          playlistName: null,
          tracks: [
            {
              encoded: '',
              identifier: trimmed,
              title,
              author: 'Direct Stream',
              durationMs: 0,
              isStream: false,
              isSeekable: true,
              uri: trimmed,
              artworkUrl: null,
              source: 'url',
              isrc: null,
              album: null,
              artistBrowseId: null,
              localPath: null,
              requester: null,
            },
          ],
        };
      }

      // Generic URL via yt-dlp fallback
      if (this.ytDlpManager.isAvailable()) {
        try {
          const stream = await this.ytDlpManager.extractAudioStream(trimmed, {
            signal: controller.signal,
            useJsRuntime: false,
          });
          if (stream.url) {
            return {
              source: 'url',
              loadType: 'track',
              playlistName: null,
              tracks: [
                {
                  encoded: '',
                  identifier: trimmed,
                  title: trimmed,
                  author: 'External Audio',
                  durationMs: 0,
                  isStream: false,
                  isSeekable: true,
                  uri: trimmed,
                  artworkUrl: null,
                  source: 'url',
                  isrc: null,
                  album: null,
                  artistBrowseId: null,
                  localPath: null,
                  requester: null,
                },
              ],
            };
          }
        } catch (err) {
          log.debug(`Generic URL resolve failed for ${trimmed}:`, err);
        }
      }

      return { source: 'url', loadType: 'empty', playlistName: null, tracks: [] };
    } finally {
      cleanup();
    }
  }

  // --- Stream Resolution, Failover & Caching (in-memory only, expire - 15m) ---

  private normalizeTargetKey(
    trackOrUri: string | Pick<Track, 'identifier' | 'uri' | 'source'>,
  ): { cacheId: string; rawIdentifier: string; uri: string | null; source?: SearchSource } {
    if (typeof trackOrUri === 'string') {
      const trimmed = trackOrUri.trim();
      const parsed = parseCanonicalTrackId(trimmed);
      if (parsed.prefix) {
        return {
          cacheId: parsed.canonicalId,
          rawIdentifier: parsed.canonicalId,
          uri: null,
          source: parsed.source ?? undefined,
        };
      }
      const ytId = extractYoutubeVideoId(trimmed);
      if (ytId) {
        const canonical = toCanonicalTrackId('youtube', ytId);
        return {
          cacheId: canonical,
          rawIdentifier: canonical,
          uri: trimmed.startsWith('http') ? trimmed : `https://www.youtube.com/watch?v=${ytId}`,
          source: 'youtube',
        };
      }
      if (isSpotifyUrlString(trimmed)) {
        return { cacheId: trimmed, rawIdentifier: trimmed, uri: trimmed, source: 'spotify' };
      }
      if (isSoundCloudUrlString(trimmed)) {
        return { cacheId: trimmed, rawIdentifier: trimmed, uri: trimmed, source: 'soundcloud' };
      }
      return { cacheId: trimmed, rawIdentifier: trimmed, uri: trimmed };
    }

    const id = trackOrUri.identifier?.trim() || '';
    const uri = trackOrUri.uri?.trim() || null;
    if (id) {
      const parsed = parseCanonicalTrackId(id);
      const cacheId = parsed.prefix ? parsed.canonicalId : id;
      return { cacheId, rawIdentifier: cacheId, uri, source: trackOrUri.source };
    }
    return { cacheId: uri || '', rawIdentifier: uri || '', uri, source: trackOrUri.source };
  }

  private makeStreamCacheKey(cacheId: string, prefer: PreferAudioFormat): string {
    return `${cacheId}::${prefer}`;
  }

  private getCachedStream(cacheKey: string): ResolvedAudioStream | null {
    const hit = this.streamCache.get(cacheKey);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      this.streamCache.delete(cacheKey);
      return null;
    }
    // Refresh LRU order
    this.streamCache.delete(cacheKey);
    this.streamCache.set(cacheKey, hit);
    return { ...hit };
  }

  private setCachedStream(cacheKey: string, stream: ResolvedAudioStream): void {
    if (this.streamCache.has(cacheKey)) {
      this.streamCache.delete(cacheKey);
    } else if (this.streamCache.size >= MAX_MEM_STREAM_CACHE) {
      const oldest = this.streamCache.keys().next().value;
      if (oldest !== undefined) this.streamCache.delete(oldest);
    }
    this.streamCache.set(cacheKey, stream);
  }

  evictStream(
    trackOrUri: string | Pick<Track, 'identifier' | 'uri' | 'source'>,
    prefer?: PreferAudioFormat,
  ): void {
    const { cacheId } = this.normalizeTargetKey(trackOrUri);
    if (!cacheId) return;
    if (prefer) {
      this.streamCache.delete(this.makeStreamCacheKey(cacheId, prefer));
    } else {
      this.streamCache.delete(this.makeStreamCacheKey(cacheId, 'opus'));
      this.streamCache.delete(this.makeStreamCacheKey(cacheId, 'aac'));
    }
  }

  /**
   * Resolves a playable direct stream URL for any supported track (`yt:`, `sc:`, `sp:`, or URL).
   * - Checks in-memory `expire - 15m` cache first (never persisted to SQLite).
   * - Automatically fails over from primary provider to bundled/user `yt-dlp.exe` if primary fails
   *   or when `opts.forceYtDlp` is requested (e.g., after an upstream HTTP 403/410).
   * - Supports immediate `AbortSignal` cancellation with zero leaked `yt-dlp.exe` processes.
   */
  async resolveStream(
    trackOrUri:
      | string
      | Pick<Track, 'identifier' | 'uri' | 'source' | 'title' | 'author' | 'durationMs' | 'isrc'>,
    opts: ResolveStreamOptions = {},
    signal?: AbortSignal,
  ): Promise<ResolvedAudioStream> {
    if (signal?.aborted) {
      throw makeAbortError(signal.reason);
    }

    const prefer: PreferAudioFormat = opts.preferFormat === 'aac' ? 'aac' : 'opus';
    const target = this.normalizeTargetKey(trackOrUri);
    if (!target.cacheId) {
      throw new Error('Cannot resolve audio stream: empty track identifier or URI');
    }

    const trackHint =
      typeof trackOrUri === 'object'
        ? { ...trackOrUri, ...opts.trackHint }
        : opts.trackHint;

    const cacheKey = this.makeStreamCacheKey(target.cacheId, prefer);

    if (!opts.bypassCache && !opts.forceYtDlp) {
      const cached = this.getCachedStream(cacheKey);
      if (cached) {
        return cached;
      }

      const existingFlight = this.inFlightResolves.get(cacheKey);
      if (existingFlight) {
        return raceWithSignal(existingFlight, signal);
      }
    }

    const { controller, cleanup } = this.createTrackedAbort(signal);

    const work = (async (): Promise<ResolvedAudioStream> => {
      try {
        const resolved = await this.performResolveStream(
          target,
          prefer,
          opts,
          trackHint,
          controller.signal,
        );
        this.setCachedStream(cacheKey, resolved);
        return resolved;
      } finally {
        cleanup();
      }
    })();

    if (!opts.bypassCache && !opts.forceYtDlp) {
      this.inFlightResolves.set(cacheKey, work);
    }

    try {
      return await work;
    } finally {
      if (this.inFlightResolves.get(cacheKey) === work) {
        this.inFlightResolves.delete(cacheKey);
      }
    }
  }

  private async performResolveStream(
    target: { cacheId: string; rawIdentifier: string; uri: string | null; source?: SearchSource },
    prefer: PreferAudioFormat,
    opts: ResolveStreamOptions,
    trackHint: ResolveStreamOptions['trackHint'],
    signal: AbortSignal,
  ): Promise<ResolvedAudioStream> {
    const parsed = parseCanonicalTrackId(target.rawIdentifier);

    // 0. Direct audio URLs (local test HTTP servers & direct CDN audio files)
    const directCandidate = target.uri ?? target.rawIdentifier;
    if (
      !parsed.prefix &&
      /^https?:\/\//i.test(directCandidate) &&
      !isYoutubeUrlString(directCandidate) &&
      !isSoundCloudUrlString(directCandidate) &&
      !isSpotifyUrlString(directCandidate) &&
      isDirectAudioUrl(directCandidate)
    ) {
      const contentType = inferDirectMime(directCandidate);
      const isOpus = contentType.includes('webm') || contentType.includes('opus');
      const isAac = contentType.includes('mp4') || contentType.includes('aac');
      const { expiresAt, upstreamExpiresAt } = computeSafeStreamExpiry(directCandidate);
      return {
        url: directCandidate,
        userAgent: DEFAULT_UA,
        contentType,
        codec: isOpus ? 'Opus 48kHz' : isAac ? 'AAC' : contentType,
        bitrateKbps: isOpus ? 160 : isAac ? 128 : undefined,
        sampleRate: isOpus ? 48000 : 44100,
        loudnessDb: null,
        clientName: 'DIRECT',
        sourceProvider: 'direct',
        expiresAt,
        ...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
      };
    }

    // 1. Spotify track (`sp:<id>` or `open.spotify.com/track/...`) -> mirror via YT Music!
    if (
      parsed.prefix === 'sp' ||
      target.source === 'spotify' ||
      (target.uri && isSpotifyUrlString(target.uri))
    ) {
      const spTarget =
        parsed.prefix === 'sp' ? parsed.canonicalId : (target.uri ?? target.rawIdentifier);
      const mirror = await this.spotifyProvider.resolveMirrorVideoId(
        spTarget,
        (q, lim, sig) => this.youtubeProvider.search(q, 'ytmusic', lim, sig),
        {
          trackHint,
          bypassCache: opts.bypassCache,
          signal,
        },
      );
      if (!mirror) {
        throw new Error(`Could not find a playable YouTube Music mirror for Spotify track ${spTarget}`);
      }
      return this.resolveYoutubeWithFailover(mirror.ytVideoId, prefer, opts, signal);
    }

    // 2. SoundCloud track (`sc:<id>` or `soundcloud.com/...`)
    if (
      parsed.prefix === 'sc' ||
      target.source === 'soundcloud' ||
      (target.uri && isSoundCloudUrlString(target.uri))
    ) {
      const scTarget =
        parsed.prefix === 'sc' ? parsed.canonicalId : (target.uri ?? target.rawIdentifier);
      if (!opts.forceYtDlp) {
        const scStream = await this.soundcloudProvider.resolveAudioStream(
          scTarget,
          { preferFormat: prefer },
          signal,
        );
        if (scStream) return scStream;
      }

      const fallbackUrl =
        target.uri && /^https?:\/\//i.test(target.uri) ? target.uri : scTarget;
      if (this.ytDlpManager.isAvailable()) {
        return this.ytDlpManager.extractAudioStream(fallbackUrl, {
          preferFormat: prefer,
          signal,
          useJsRuntime: false,
        });
      }
      throw new Error(`Could not resolve SoundCloud audio stream for ${scTarget}`);
    }

    // 3. YouTube / YouTube Music (`yt:<id>`, bare 11-char ID, or YouTube URL)
    const ytVideoId =
      (parsed.prefix === 'yt' ? parsed.rawId : null) ??
      extractYoutubeVideoId(target.uri ?? target.rawIdentifier);
    if (ytVideoId) {
      return this.resolveYoutubeWithFailover(ytVideoId, prefer, opts, signal);
    }

    // 4. Generic external URL via yt-dlp.exe
    const fallbackUrl = target.uri ?? target.rawIdentifier;
    if (/^https?:\/\//i.test(fallbackUrl) && this.ytDlpManager.isAvailable()) {
      return this.ytDlpManager.extractAudioStream(fallbackUrl, {
        preferFormat: prefer,
        signal,
        useJsRuntime: false,
      });
    }

    throw new Error(`Unsupported audio stream target: ${target.rawIdentifier}`);
  }

  private async resolveYoutubeWithFailover(
    videoId: string,
    prefer: PreferAudioFormat,
    opts: ResolveStreamOptions,
    signal: AbortSignal,
  ): Promise<ResolvedAudioStream> {
    if (!opts.forceYtDlp) {
      try {
        const primary = await this.youtubeProvider.resolveAudioStream(
          videoId,
          {
            preferFormat: prefer,
            forceRefreshVisitorData: opts.forceRefreshVisitorData,
          },
          signal,
        );
        if (primary) return primary;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError' || signal.aborted) {
          throw err;
        }
        log.warn(`Primary youtubei.js resolve failed for ${videoId}, failing over to yt-dlp:`, err);
      }
    }

    // Resilient failover to bundled/user yt-dlp.exe
    if (this.ytDlpManager.isAvailable()) {
      const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
      return this.ytDlpManager.extractAudioStream(watchUrl, {
        preferFormat: prefer,
        signal,
      });
    }

    throw new Error(
      `Failed to resolve YouTube stream for ${videoId} and yt-dlp.exe fallback is unavailable`,
    );
  }

  /**
   * Handles upstream HTTP 403/410 by evicting the stale cached URL and re-resolving fresh,
   * automatically escalating to `yt-dlp.exe` if primary already failed or `forceYtDlp` is requested.
   */
  async handleStreamHttpFailure(
    trackOrUri:
      | string
      | Pick<Track, 'identifier' | 'uri' | 'source' | 'title' | 'author' | 'durationMs' | 'isrc'>,
    httpStatus: number,
    opts: ResolveStreamOptions = {},
    signal?: AbortSignal,
  ): Promise<ResolvedAudioStream> {
    const prefer: PreferAudioFormat = opts.preferFormat === 'aac' ? 'aac' : 'opus';
    this.evictStream(trackOrUri, prefer);
    log.warn(`Upstream returned HTTP ${httpStatus}; forcing fresh stream re-resolution`);
    return this.resolveStream(
      trackOrUri,
      {
        ...opts,
        preferFormat: prefer,
        bypassCache: true,
        forceRefreshVisitorData: true,
        forceYtDlp: opts.forceYtDlp ?? (httpStatus === 403 || httpStatus === 410),
      },
      signal,
    );
  }

  /**
   * Pre-resolves the next track in the queue for instant (<250ms) track skips.
   * Immediately cancels any stale in-flight pre-resolve from an earlier track/skip!
   */
  preResolve(
    track: Pick<Track, 'identifier' | 'uri' | 'source' | 'title' | 'author' | 'durationMs' | 'isrc'>,
    prefer: PreferAudioFormat = 'opus',
  ): void {
    if (this.shuttingDown) return;
    if (track.source === 'local') return;

    const target = this.normalizeTargetKey(track);
    if (!target.cacheId) return;

    const cacheKey = this.makeStreamCacheKey(target.cacheId, prefer);
    if (this.getCachedStream(cacheKey)) return;

    // Cancel any stale pre-resolve immediately
    if (this.preResolveAbort) {
      this.preResolveAbort.abort(new Error('Superseded by newer pre-resolve'));
      this.preResolveAbort = null;
    }

    const gen = ++this.preResolveGeneration;
    const abort = new AbortController();
    this.preResolveAbort = abort;

    void this.resolveStream(track, { preferFormat: prefer }, abort.signal)
      .catch((err) => {
        if ((err as { name?: string })?.name !== 'AbortError') {
          log.debug(`Pre-resolve skipped for ${target.cacheId}:`, err);
        }
      })
      .finally(() => {
        if (this.preResolveGeneration === gen && this.preResolveAbort === abort) {
          this.preResolveAbort = null;
        }
      });
  }

  cancelPreResolve(): void {
    if (this.preResolveAbort) {
      this.preResolveAbort.abort(new Error('Pre-resolve cancelled'));
      this.preResolveAbort = null;
    }
    this.preResolveGeneration += 1;
  }

  // --- Artist & Up Next Helpers ---

  async getArtist(
    artistName: string,
    browseId?: string | null,
    limit = 25,
    signal?: AbortSignal,
  ): Promise<ArtistRemoteData> {
    const { controller, cleanup } = this.createTrackedAbort(signal);
    try {
      return await this.youtubeProvider.getArtist(artistName, browseId, limit, controller.signal);
    } finally {
      cleanup();
    }
  }

  async getUpNext(videoIdOrCanonical: string, limit = 12, signal?: AbortSignal): Promise<Track[]> {
    const { controller, cleanup } = this.createTrackedAbort(signal);
    try {
      return await this.youtubeProvider.getUpNext(videoIdOrCanonical, limit, controller.signal);
    } finally {
      cleanup();
    }
  }

  // --- Source Management (yt-dlp updates + Spotify optional OAuth) ---

  async checkYtDlpUpdate(signal?: AbortSignal): Promise<YtDlpCheckUpdateResponse> {
    return this.ytDlpManager.checkForUpdate(signal);
  }

  async updateYtDlp(signal?: AbortSignal): Promise<YtDlpUpdateResponse> {
    const result = await this.ytDlpManager.selfUpdate(undefined, signal);
    this.emit('statusChange', this.getStatus());
    return result;
  }

  getSpotifyStatus(): SpotifyCredentialsResponse {
    return this.spotifyProvider.getCredentialsStatus();
  }

  updateSpotifyCredentials(opts: {
    clientId?: string;
    clientSecret?: string;
    clear?: boolean;
  }): SpotifyCredentialsResponse {
    const status = opts.clear
      ? this.spotifyProvider.clearCredentials()
      : this.spotifyProvider.setCredentials(opts.clientId, opts.clientSecret);
    this.emit('statusChange', this.getStatus());
    return status;
  }

  /**
   * Aborts all in-flight searches/resolutions/pre-resolves and terminates all active `yt-dlp.exe` child trees.
   */
  shutdown(): void {
    this.shuttingDown = true;
    this.cancelPreResolve();
    for (const ctrl of Array.from(this.activeAbortControllers)) {
      try {
        ctrl.abort(new Error('AudioSourceService shutting down'));
      } catch {
        // Ignore
      }
    }
    this.activeAbortControllers.clear();
    this.inFlightResolves.clear();
    this.streamCache.clear();
    this.ytDlpManager.killAllActive();
  }
}
