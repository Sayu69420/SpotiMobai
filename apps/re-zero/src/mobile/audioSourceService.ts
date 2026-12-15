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
import { extractYoutubeVideoId } from './fastYoutubeService';
import { createLogger } from './logger';
import { isAbortError, makeAbortError, mobileFetch, raceWithSignal } from './net';
import { SoundCloudProvider, isSoundCloudUrlString } from './soundcloudProvider';
import { SpotifyProvider, isSpotifyUrlString } from './spotifyProvider';
import { YoutubeProvider, isYoutubeUrlString } from './youtubeProvider';
import {
  computeSafeStreamExpiry,
  type ArtistRemoteData,
  type PreferAudioFormat,
  type ProviderUrlResolution,
  type ResolvedAudioStream,
  type ResolveStreamOptions,
} from './types';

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

function extname(pathname: string): string {
  const seg = pathname.split('/').pop() ?? '';
  const idx = seg.lastIndexOf('.');
  return idx > 0 ? seg.slice(idx).toLowerCase() : '';
}

function basename(pathname: string): string {
  const seg = pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function isHttpOrSpotifyUrl(input: string): boolean {
  const trimmed = input.trim();
  return /^https?:\/\//i.test(trimmed) || /^spotify:(?:track|album|playlist|artist):/i.test(trimmed);
}

function isDirectAudioUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return true;
    const ext = extname(parsed.pathname);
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
    const ext = extname(parsed.pathname);
    if (ext && DIRECT_MIME_BY_EXT[ext]) return DIRECT_MIME_BY_EXT[ext];
  } catch {
    // ignore
  }
  return 'audio/mpeg';
}

function interleaveTracks(buckets: Track[][], limit: number): Track[] {
  const out: Track[] = [];
  const seen = new Set<string>();
  const cursors = buckets.map(() => 0);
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

export class AudioSourceService {
  public readonly youtubeProvider = new YoutubeProvider();
  public readonly soundcloudProvider = new SoundCloudProvider({ fetchImpl: mobileFetch });
  public readonly spotifyProvider = new SpotifyProvider({ fetchImpl: mobileFetch });

  private readonly allSearchTimeoutMs = ALL_SEARCH_PROVIDER_TIMEOUT_MS;
  private readonly streamCache = new Map<string, ResolvedAudioStream>();
  private readonly inFlightResolves = new Map<string, Promise<ResolvedAudioStream>>();
  private readonly activeAbortControllers = new Set<AbortController>();

  private preResolveAbort: AbortController | null = null;
  private preResolveGeneration = 0;
  private proxyPort: number | null = null;
  private initialized = false;
  private initializing = false;
  private statusListener: ((status: AudioEngineStatus) => void) | null = null;

  onStatusChange(listener: ((status: AudioEngineStatus) => void) | null): void {
    this.statusListener = listener;
  }

  private emitStatus(): void {
    try {
      this.statusListener?.(this.getStatus());
    } catch {
      // ignore
    }
  }

  setProxyPort(port: number | null): void {
    this.proxyPort = port && port > 0 ? port : null;
    this.emitStatus();
  }

  getProxyPort(): number | null {
    return this.proxyPort;
  }

  async init(_timeoutMs = 3500): Promise<AudioEngineStatus> {
    this.initializing = true;
    this.emitStatus();
    await this.youtubeProvider.init();
    this.initializing = false;
    this.initialized = true;
    const status = this.getStatus();
    this.emitStatus();
    return status;
  }

  getStatus(): AudioEngineStatus {
    const innertubeReady = this.youtubeProvider.isReady();
    let state: AudioEngineState;
    if (this.initializing && !this.initialized) state = 'initializing';
    else if (innertubeReady) state = 'ready';
    else state = this.initialized ? 'offline' : 'initializing';
    return {
      state,
      primaryEngine: 'youtubei',
      innertubeReady,
      ytDlpReady: false,
      ytDlpVersion: null,
      ytDlpSource: 'missing',
      ytDlpPath: null,
      soundcloudReady: true,
      spotifyMode: this.spotifyProvider.getMode(),
      proxyPort: this.proxyPort,
      activeYtDlpProcesses: 0,
    };
  }

  isReady(): boolean {
    return this.initialized && this.youtubeProvider.isReady();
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
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    return {
      controller,
      cleanup: () => {
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        this.activeAbortControllers.delete(controller);
      },
    };
  }

  // --- Search & URL resolution ---

  async search(
    query: string,
    source: SearchFilterSource = 'all',
    limit = 15,
    signal?: AbortSignal,
  ): Promise<SearchResult> {
    const trimmed = query.trim();
    if (!trimmed) return { source, loadType: 'empty', tracks: [] };
    const clamped = Math.max(1, Math.min(50, limit));

    if (source === 'url' || isHttpOrSpotifyUrl(trimmed)) {
      const urlRes = await this.resolveUrl(trimmed, signal);
      return {
        source: urlRes.source,
        loadType: urlRes.loadType,
        playlistName: urlRes.playlistName,
        tracks: urlRes.tracks,
      };
    }

    if (source === 'local') return { source: 'local', loadType: 'empty', tracks: [] };

    const { controller, cleanup } = this.createTrackedAbort(signal);
    try {
      if (source === 'ytmusic' || source === 'youtube') {
        const tracks = await this.youtubeProvider.search(trimmed, source, clamped, controller.signal);
        return { source, loadType: tracks.length > 0 ? 'search' : 'empty', tracks };
      }
      if (source === 'soundcloud') {
        const tracks = await this.soundcloudProvider.search(trimmed, clamped, controller.signal);
        return { source: 'soundcloud', loadType: tracks.length > 0 ? 'search' : 'empty', tracks };
      }
      if (source === 'spotify') {
        try {
          const spRes = await this.spotifyProvider.search(trimmed, clamped, controller.signal);
          return {
            source: 'spotify',
            loadType: spRes.tracks.length > 0 ? 'search' : 'empty',
            tracks: spRes.tracks,
            needsSpotifyAuth: spRes.needsSpotifyAuth,
          };
        } catch (err) {
          if (isAbortError(err)) throw err;
          return { source: 'spotify', loadType: 'empty', tracks: [], needsSpotifyAuth: false };
        }
      }
      if (source === 'bandcamp') return { source: 'bandcamp', loadType: 'empty', tracks: [] };

      // source === 'all'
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
        runWithTimeout('ytmusic', (s) => this.youtubeProvider.search(trimmed, 'ytmusic', perProviderLimit, s), []),
        runWithTimeout('soundcloud', (s) => this.soundcloudProvider.search(trimmed, Math.min(8, perProviderLimit), s), []),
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
    if (!trimmed) return { source: 'url', loadType: 'empty', playlistName: null, tracks: [] };
    const { controller, cleanup } = this.createTrackedAbort(signal);
    try {
      if (isSpotifyUrlString(trimmed)) return await this.spotifyProvider.resolveUrl(trimmed, controller.signal);
      if (isSoundCloudUrlString(trimmed)) return await this.soundcloudProvider.resolveUrl(trimmed, controller.signal);
      if (isYoutubeUrlString(trimmed)) return await this.youtubeProvider.resolveUrl(trimmed, controller.signal);

      if (/^https?:\/\//i.test(trimmed) && isDirectAudioUrl(trimmed)) {
        let title = 'Direct Audio';
        try {
          title = basename(new URL(trimmed).pathname) || 'Direct Audio';
        } catch {
          // ignore
        }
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
      return { source: 'url', loadType: 'empty', playlistName: null, tracks: [] };
    } finally {
      cleanup();
    }
  }

  // --- Stream resolution / caching ---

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
      if (isSpotifyUrlString(trimmed)) return { cacheId: trimmed, rawIdentifier: trimmed, uri: trimmed, source: 'spotify' };
      if (isSoundCloudUrlString(trimmed)) return { cacheId: trimmed, rawIdentifier: trimmed, uri: trimmed, source: 'soundcloud' };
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
    this.streamCache.delete(cacheKey);
    this.streamCache.set(cacheKey, hit);
    return { ...hit };
  }

  private setCachedStream(cacheKey: string, stream: ResolvedAudioStream): void {
    if (this.streamCache.has(cacheKey)) this.streamCache.delete(cacheKey);
    else if (this.streamCache.size >= MAX_MEM_STREAM_CACHE) {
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
    if (prefer) this.streamCache.delete(this.makeStreamCacheKey(cacheId, prefer));
    else {
      this.streamCache.delete(this.makeStreamCacheKey(cacheId, 'opus'));
      this.streamCache.delete(this.makeStreamCacheKey(cacheId, 'aac'));
    }
  }

  async resolveStream(
    trackOrUri:
      | string
      | Pick<Track, 'identifier' | 'uri' | 'source' | 'title' | 'author' | 'durationMs' | 'isrc'>,
    opts: ResolveStreamOptions = {},
    signal?: AbortSignal,
  ): Promise<ResolvedAudioStream> {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const prefer: PreferAudioFormat = opts.preferFormat === 'aac' ? 'aac' : 'opus';
    const target = this.normalizeTargetKey(trackOrUri);
    if (!target.cacheId) throw new Error('Cannot resolve audio stream: empty track identifier or URI');

    const trackHint =
      typeof trackOrUri === 'object' ? { ...trackOrUri, ...opts.trackHint } : opts.trackHint;
    const cacheKey = this.makeStreamCacheKey(target.cacheId, prefer);

    if (!opts.bypassCache) {
      const cached = this.getCachedStream(cacheKey);
      if (cached) return cached;
      const existingFlight = this.inFlightResolves.get(cacheKey);
      if (existingFlight) return raceWithSignal(existingFlight, signal);
    }

    const { controller, cleanup } = this.createTrackedAbort(signal);
    const work = (async (): Promise<ResolvedAudioStream> => {
      try {
        const resolved = await this.performResolveStream(target, prefer, opts, trackHint, controller.signal);
        this.setCachedStream(cacheKey, resolved);
        return resolved;
      } finally {
        cleanup();
      }
    })();

    if (!opts.bypassCache) this.inFlightResolves.set(cacheKey, work);
    try {
      return await work;
    } finally {
      if (this.inFlightResolves.get(cacheKey) === work) this.inFlightResolves.delete(cacheKey);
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
    const directCandidate = target.uri ?? target.rawIdentifier;

    // 0. Direct audio URLs
    if (
      !parsed.prefix &&
      /^https?:\/\//i.test(directCandidate) &&
      !isYoutubeUrlString(directCandidate) &&
      !isSoundCloudUrlString(directCandidate) &&
      !isSpotifyUrlString(directCandidate) &&
      (isDirectAudioUrl(directCandidate) || target.source === 'url')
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

    // 1. Spotify -> YouTube Music mirror
    if (
      parsed.prefix === 'sp' ||
      target.source === 'spotify' ||
      (target.uri && isSpotifyUrlString(target.uri))
    ) {
      const spTarget = parsed.prefix === 'sp' ? parsed.canonicalId : (target.uri ?? target.rawIdentifier);
      const mirror = await this.spotifyProvider.resolveMirrorVideoId(
        spTarget,
        (q, lim, sig) => this.youtubeProvider.search(q, 'ytmusic', lim, sig),
        { trackHint, bypassCache: opts.bypassCache, signal },
      );
      if (!mirror) {
        throw new Error(`Could not find a playable YouTube Music mirror for Spotify track ${spTarget}`);
      }
      return this.resolveYoutubeWithFailover(mirror.ytVideoId, prefer, opts, signal);
    }

    // 2. SoundCloud
    if (
      parsed.prefix === 'sc' ||
      target.source === 'soundcloud' ||
      (target.uri && isSoundCloudUrlString(target.uri))
    ) {
      const scTarget = parsed.prefix === 'sc' ? parsed.canonicalId : (target.uri ?? target.rawIdentifier);
      const scStream = await this.soundcloudProvider.resolveAudioStream(
        scTarget,
        { preferFormat: prefer },
        signal,
      );
      if (scStream) return scStream;
      throw new Error(`Could not resolve SoundCloud audio stream for ${scTarget}`);
    }

    // 3. YouTube / YouTube Music
    const ytVideoId =
      (parsed.prefix === 'yt' ? parsed.rawId : null) ??
      extractYoutubeVideoId(target.uri ?? target.rawIdentifier);
    if (ytVideoId) return this.resolveYoutubeWithFailover(ytVideoId, prefer, opts, signal);

    // 4. Fallback for any other http(s) URL: play directly
    const fallbackUrl = target.uri ?? target.rawIdentifier;
    if (/^https?:\/\//i.test(fallbackUrl)) {
      const contentType = inferDirectMime(fallbackUrl);
      const { expiresAt } = computeSafeStreamExpiry(fallbackUrl);
      return {
        url: fallbackUrl,
        userAgent: DEFAULT_UA,
        contentType,
        loudnessDb: null,
        clientName: 'DIRECT',
        sourceProvider: 'direct',
        expiresAt,
      };
    }

    throw new Error(`Unsupported audio stream target: ${target.rawIdentifier}`);
  }

  private async resolveYoutubeWithFailover(
    videoId: string,
    prefer: PreferAudioFormat,
    opts: ResolveStreamOptions,
    signal: AbortSignal,
  ): Promise<ResolvedAudioStream> {
    try {
      const primary = await this.youtubeProvider.resolveAudioStream(
        videoId,
        { preferFormat: prefer, forceRefreshVisitorData: opts.forceRefreshVisitorData },
        signal,
      );
      if (primary) return primary;
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw err;
      log.warn(`Fast YouTube resolve failed for ${videoId}:`, err);
      throw err;
    }
    throw new Error(`Failed to resolve YouTube stream for ${videoId}`);
  }

  async handleStreamHttpFailure(
    trackOrUri:
      | string
      | Pick<Track, 'identifier' | 'uri' | 'source' | 'title' | 'author' | 'durationMs' | 'isrc'>,
    _httpStatus: number,
    opts: ResolveStreamOptions = {},
    signal?: AbortSignal,
  ): Promise<ResolvedAudioStream> {
    const prefer: PreferAudioFormat = opts.preferFormat === 'aac' ? 'aac' : 'opus';
    this.evictStream(trackOrUri, prefer);
    return this.resolveStream(
      trackOrUri,
      { ...opts, preferFormat: prefer, bypassCache: true, forceRefreshVisitorData: true },
      signal,
    );
  }

  preResolve(
    track: Pick<Track, 'identifier' | 'uri' | 'source' | 'title' | 'author' | 'durationMs' | 'isrc'>,
    prefer: PreferAudioFormat = 'opus',
  ): void {
    if (track.source === 'local') return;
    const target = this.normalizeTargetKey(track);
    if (!target.cacheId) return;
    const cacheKey = this.makeStreamCacheKey(target.cacheId, prefer);
    if (this.getCachedStream(cacheKey)) return;
    if (this.preResolveAbort) {
      this.preResolveAbort.abort(new Error('Superseded by newer pre-resolve'));
      this.preResolveAbort = null;
    }
    const gen = ++this.preResolveGeneration;
    const abort = new AbortController();
    this.preResolveAbort = abort;
    void this.resolveStream(track, { preferFormat: prefer }, abort.signal)
      .catch((err) => {
        if (!isAbortError(err)) log.debug(`Pre-resolve skipped for ${target.cacheId}:`, err);
      })
      .finally(() => {
        if (this.preResolveGeneration === gen && this.preResolveAbort === abort) this.preResolveAbort = null;
      });
  }

  cancelPreResolve(): void {
    if (this.preResolveAbort) {
      this.preResolveAbort.abort(new Error('Pre-resolve cancelled'));
      this.preResolveAbort = null;
    }
    this.preResolveGeneration += 1;
  }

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

  // --- Source management ---

  async checkYtDlpUpdate(_signal?: AbortSignal): Promise<YtDlpCheckUpdateResponse> {
    return {
      currentVersion: null,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      source: 'missing',
      error: 'yt-dlp is not used on Android — streaming is handled in-app.',
    };
  }

  async updateYtDlp(_signal?: AbortSignal): Promise<YtDlpUpdateResponse> {
    return {
      updated: false,
      previousVersion: null,
      version: null,
      path: null,
      source: 'missing',
      message: 'yt-dlp is not used on Android — streaming is handled in-app.',
    };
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
    this.emitStatus();
    return status;
  }

  shutdown(): void {
    this.cancelPreResolve();
    for (const ctrl of Array.from(this.activeAbortControllers)) {
      try {
        ctrl.abort(new Error('AudioSourceService shutting down'));
      } catch {
        // ignore
      }
    }
    this.activeAbortControllers.clear();
    this.inFlightResolves.clear();
    this.streamCache.clear();
  }
}
