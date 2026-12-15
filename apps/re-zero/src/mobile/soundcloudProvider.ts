import { parseCanonicalTrackId, toCanonicalTrackId, type Track } from '@kaijin-re-zero/shared';
import { createLogger } from './logger';
import { storeGetJson, storeSetJson, storeRemove } from './storage';
import { withTimeoutSignal } from './net';
import {
  computeSafeStreamExpiry,
  type PreferAudioFormat,
  type ProviderUrlResolution,
  type ResolvedAudioStream,
} from './types';

const log = createLogger('audio:soundcloud-provider');

const SC_API_BASE = 'https://api-v2.soundcloud.com';
const SC_WEB_URL = 'https://soundcloud.com';
export const SC_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CLIENT_ID_TTL_MS = 24 * 60 * 60 * 1000;
const SC_CLIENT_CACHE_KEY = 'soundcloudClientId';

interface SoundCloudTranscoding {
  url?: string;
  preset?: string;
  quality?: string;
  duration?: number;
  snipped?: boolean;
  format?: {
    protocol?: string;
    mime_type?: string;
  };
}

interface SoundCloudTrackPayload {
  kind?: string;
  id?: number | string;
  title?: string;
  duration?: number;
  full_duration?: number;
  permalink_url?: string;
  artwork_url?: string | null;
  policy?: string;
  track_authorization?: string;
  user?: {
    id?: number;
    username?: string;
    avatar_url?: string | null;
    permalink_url?: string;
  };
  media?: {
    transcodings?: SoundCloudTranscoding[];
  };
}

interface SoundCloudPlaylistPayload {
  kind?: string;
  id?: number | string;
  title?: string;
  artwork_url?: string | null;
  tracks?: SoundCloudTrackPayload[];
}

interface SoundCloudUserPayload {
  kind?: string;
  id?: number | string;
  username?: string;
}

export interface SoundCloudProviderOptions {
  fetchImpl?: typeof fetch;
}

function upgradeSoundCloudArtwork(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  return trimmed.replace(/-large(\.\w+)$/i, '-t500x500$1');
}

function mapSoundCloudTrack(item: SoundCloudTrackPayload): Track | null {
  if (item.id === undefined || item.id === null) return null;
  const rawId = String(item.id).trim();
  const title = item.title?.trim();
  if (!rawId || !title) return null;

  const durationMs =
    typeof item.full_duration === 'number' && item.full_duration > 0
      ? Math.round(item.full_duration)
      : typeof item.duration === 'number' && item.duration > 0
        ? Math.round(item.duration)
        : 0;

  return {
    encoded: '',
    identifier: toCanonicalTrackId('soundcloud', rawId),
    title,
    author: item.user?.username?.trim() || 'SoundCloud Artist',
    durationMs,
    isStream: false,
    isSeekable: true,
    uri: item.permalink_url?.trim() || `https://api-v2.soundcloud.com/tracks/${rawId}`,
    artworkUrl: upgradeSoundCloudArtwork(item.artwork_url ?? item.user?.avatar_url),
    source: 'soundcloud',
    isrc: null,
    album: null,
    artistBrowseId: null,
    localPath: null,
    requester: null,
  };
}

export function isSoundCloudUrlString(input: string): boolean {
  try {
    const parsed = new URL(input.trim());
    const host = parsed.hostname.toLowerCase();
    return host === 'soundcloud.com' || host.endsWith('.soundcloud.com') || host === 'snd.sc';
  } catch {
    return false;
  }
}

export class SoundCloudProvider {
  private readonly fetchImpl: typeof fetch;
  private cachedClientId: { value: string; expiresAt: number } | null = null;
  private discoveryInFlight: Promise<string | null> | null = null;
  private readonly permalinkByTrackId = new Map<string, string>();

  constructor(private readonly options: SoundCloudProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.loadDiskCache();
  }

  isReady(): boolean {
    return Boolean(this.cachedClientId?.value);
  }

  private loadDiskCache(): void {
    const parsed = storeGetJson<{ clientId?: unknown; expiresAt?: unknown }>(SC_CLIENT_CACHE_KEY, {});
    if (
      parsed &&
      typeof parsed.clientId === 'string' &&
      parsed.clientId.length >= 16 &&
      typeof parsed.expiresAt === 'number' &&
      parsed.expiresAt > Date.now()
    ) {
      this.cachedClientId = { value: parsed.clientId, expiresAt: parsed.expiresAt };
    }
  }

  private saveDiskCache(clientId: string, expiresAt: number): void {
    storeSetJson(SC_CLIENT_CACHE_KEY, { clientId, expiresAt, updatedAt: new Date().toISOString() });
  }

  invalidateClientId(): void {
    this.cachedClientId = null;
    storeRemove(SC_CLIENT_CACHE_KEY);
  }

  async getClientId(forceRefresh = false, signal?: AbortSignal): Promise<string | null> {
    if (!forceRefresh && this.cachedClientId && this.cachedClientId.expiresAt > Date.now()) {
      return this.cachedClientId.value;
    }
    if (this.discoveryInFlight && !forceRefresh) return this.discoveryInFlight;

    const work: Promise<string | null> = (async (): Promise<string | null> => {
      try {
        const homeRes = await this.fetchImpl(SC_WEB_URL, {
          headers: { 'User-Agent': SC_UA },
          signal: withTimeoutSignal(signal, 5000),
        });
        if (!homeRes.ok) return null;
        const html = await homeRes.text();

        const scriptUrls = Array.from(
          html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g),
        ).map((m) => m[1]);

        for (const scriptUrl of [...scriptUrls].reverse().slice(0, 10)) {
          if (signal?.aborted) return null;
          try {
            const jsRes = await this.fetchImpl(scriptUrl, {
              headers: { 'User-Agent': SC_UA },
              signal: withTimeoutSignal(signal, 4500),
            });
            if (!jsRes.ok) continue;
            const js = await jsRes.text();
            const match = /client_id\s*[:=]\s*["']([a-zA-Z0-9]{20,40})["']/.exec(js);
            if (match?.[1]) {
              const expiresAt = Date.now() + CLIENT_ID_TTL_MS;
              this.cachedClientId = { value: match[1], expiresAt };
              this.saveDiskCache(match[1], expiresAt);
              log.info('Discovered fresh SoundCloud public client_id');
              return match[1];
            }
          } catch {
            // Try next asset bundle
          }
        }
        return null;
      } catch (err) {
        log.debug('SoundCloud client_id discovery failed:', err);
        return null;
      }
    })();

    this.discoveryInFlight = work;
    work.finally(() => {
      if (this.discoveryInFlight === work) this.discoveryInFlight = null;
    });
    return work;
  }

  private async apiGetJson<T>(
    endpointPath: string,
    params: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const clientId = await this.getClientId(attempt > 0, signal);
      if (!clientId) throw new Error('Unable to discover SoundCloud public client_id');

      const url = new URL(`${SC_API_BASE}${endpointPath}`);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      url.searchParams.set('client_id', clientId);

      const res = await this.fetchImpl(url.toString(), {
        headers: { 'User-Agent': SC_UA, Accept: 'application/json' },
        signal: withTimeoutSignal(signal, 6000),
      });

      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        log.warn(`SoundCloud API returned HTTP ${res.status}; refreshing client_id and retrying once`);
        this.invalidateClientId();
        continue;
      }
      if (!res.ok) throw new Error(`SoundCloud API ${endpointPath} returned HTTP ${res.status}`);
      return (await res.json()) as T;
    }
    throw new Error(`SoundCloud API ${endpointPath} failed after client_id refresh`);
  }

  async search(query: string, limit = 15, signal?: AbortSignal): Promise<Track[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const clamped = Math.max(1, Math.min(30, limit));

    try {
      const data = await this.apiGetJson<{ collection?: SoundCloudTrackPayload[] }>(
        '/search/tracks',
        { q: trimmed, limit: String(clamped), linked_partitioning: '1' },
        signal,
      );
      const tracks: Track[] = [];
      for (const item of data.collection ?? []) {
        const mapped = mapSoundCloudTrack(item);
        if (!mapped) continue;
        if (item.permalink_url && item.id !== undefined) {
          this.permalinkByTrackId.set(String(item.id), item.permalink_url);
        }
        tracks.push(mapped);
        if (tracks.length >= clamped) break;
      }
      return tracks;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      log.debug(`SoundCloud v2 search failed for "${trimmed}":`, err);
      return [];
    }
  }

  async resolveUrl(url: string, signal?: AbortSignal): Promise<ProviderUrlResolution> {
    const trimmed = url.trim();
    try {
      const resolved = await this.apiGetJson<
        SoundCloudTrackPayload | SoundCloudPlaylistPayload | SoundCloudUserPayload
      >('/resolve', { url: trimmed }, signal);

      if (resolved.kind === 'track') {
        const track = mapSoundCloudTrack(resolved as SoundCloudTrackPayload);
        if (track) {
          const scTrack = resolved as SoundCloudTrackPayload;
          if (scTrack.id !== undefined && scTrack.permalink_url) {
            this.permalinkByTrackId.set(String(scTrack.id), scTrack.permalink_url);
          }
          return { source: 'soundcloud', loadType: 'track', playlistName: null, tracks: [track] };
        }
      }

      if (resolved.kind === 'playlist') {
        const pl = resolved as SoundCloudPlaylistPayload;
        const rawTracks = pl.tracks ?? [];
        const complete: SoundCloudTrackPayload[] = [];
        const stubIds: string[] = [];
        for (const t of rawTracks) {
          if (t.title) complete.push(t);
          else if (t.id !== undefined) stubIds.push(String(t.id));
        }
        for (let i = 0; i < stubIds.length && complete.length < 150; i += 50) {
          const batch = stubIds.slice(i, i + 50);
          try {
            const hydrated = await this.apiGetJson<SoundCloudTrackPayload[]>(
              '/tracks',
              { ids: batch.join(',') },
              signal,
            );
            if (Array.isArray(hydrated)) complete.push(...hydrated);
          } catch {
            break;
          }
        }
        const tracks = complete
          .map((t) => {
            if (t.id !== undefined && t.permalink_url) {
              this.permalinkByTrackId.set(String(t.id), t.permalink_url);
            }
            return mapSoundCloudTrack(t);
          })
          .filter((t): t is Track => t !== null);
        if (tracks.length > 0) {
          return {
            source: 'soundcloud',
            loadType: 'playlist',
            playlistName: pl.title?.trim() || 'SoundCloud Playlist',
            tracks,
          };
        }
      }

      if (resolved.kind === 'user' && resolved.id !== undefined) {
        const user = resolved as SoundCloudUserPayload;
        const userTracks = await this.apiGetJson<{ collection?: SoundCloudTrackPayload[] }>(
          `/users/${user.id}/tracks`,
          { limit: '25' },
          signal,
        );
        const tracks = (userTracks.collection ?? [])
          .map(mapSoundCloudTrack)
          .filter((t): t is Track => t !== null);
        if (tracks.length > 0) {
          return {
            source: 'soundcloud',
            loadType: 'playlist',
            playlistName: user.username?.trim() || 'SoundCloud Artist',
            tracks,
          };
        }
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      log.debug(`SoundCloud API resolve failed for ${trimmed}:`, err);
    }
    return { source: 'soundcloud', loadType: 'empty', playlistName: null, tracks: [] };
  }

  async resolveAudioStream(
    idOrUrl: string,
    _opts: { preferFormat?: PreferAudioFormat } = {},
    signal?: AbortSignal,
  ): Promise<ResolvedAudioStream | null> {
    const parsed = parseCanonicalTrackId(idOrUrl);
    const isUrl = /^https?:\/\//i.test(idOrUrl.trim());
    const rawId = parsed.prefix === 'sc' ? parsed.rawId : !isUrl ? idOrUrl.trim() : null;

    let trackPayload: SoundCloudTrackPayload | null = null;
    try {
      if (isUrl && isSoundCloudUrlString(idOrUrl)) {
        const res = await this.apiGetJson<SoundCloudTrackPayload>('/resolve', { url: idOrUrl.trim() }, signal);
        if (res.kind === 'track') trackPayload = res;
      } else if (rawId && /^\d+$/.test(rawId)) {
        trackPayload = await this.apiGetJson<SoundCloudTrackPayload>(`/tracks/${rawId}`, {}, signal);
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      log.debug(`SoundCloud track metadata fetch failed for ${idOrUrl}:`, err);
    }

    if (trackPayload?.media?.transcodings?.length) {
      const transcodings = trackPayload.media.transcodings.filter(
        (t) => typeof t.url === 'string' && t.url.length > 0 && !t.snipped,
      );
      const pool = transcodings.length > 0 ? transcodings : trackPayload.media.transcodings;
      const progressive = pool.find((t) => t.format?.protocol === 'progressive');
      const hlsAacAll = pool.filter(
        (t) => t.format?.protocol === 'hls' && (t.format.mime_type ?? '').toLowerCase().includes('mp4'),
      );
      const hlsAac =
        hlsAacAll.find((t) => t.preset === 'aac_160k') ??
        hlsAacAll.find((t) => t.quality === 'sq') ??
        hlsAacAll[0];
      const hlsMp3 = pool.find(
        (t) =>
          t.format?.protocol === 'hls' &&
          (t.format.mime_type ?? '').toLowerCase().includes('mpeg') &&
          !(t.format.mime_type ?? '').toLowerCase().includes('mpegurl'),
      );
      const concreteFallback = pool.find(
        (t) => t.preset !== 'abr_sq' && !(t.format?.mime_type ?? '').toLowerCase().includes('mpegurl'),
      );
      const chosen = progressive ?? hlsAac ?? hlsMp3 ?? concreteFallback ?? pool[0];

      if (chosen?.url) {
        try {
          const streamUrl = await this.resolveTranscodingMediaUrl(
            chosen.url,
            trackPayload.track_authorization,
            signal,
          );
          if (streamUrl) {
            const isHls = chosen.format?.protocol === 'hls' || streamUrl.includes('.m3u8');
            const mimeRaw = (chosen.format?.mime_type ?? '').toLowerCase();
            const isAac = mimeRaw.includes('mp4') || mimeRaw.includes('aac');
            const isOpus = mimeRaw.includes('opus') || mimeRaw.includes('ogg');
            const contentType = isAac ? 'audio/mp4' : isOpus ? 'audio/ogg' : 'audio/mpeg';
            const { expiresAt, upstreamExpiresAt } = computeSafeStreamExpiry(streamUrl);
            return {
              url: streamUrl,
              userAgent: SC_UA,
              contentType,
              codec: isAac ? 'AAC' : isOpus ? 'Opus 48kHz' : 'MP3',
              bitrateKbps: isAac ? 160 : 128,
              sampleRate: isOpus ? 48000 : 44100,
              loudnessDb: null,
              clientName: isHls ? 'SOUNDCLOUD_HLS' : 'SOUNDCLOUD_PROGRESSIVE',
              sourceProvider: 'soundcloud',
              isHls,
              expiresAt,
              ...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
            };
          }
        } catch (err) {
          if ((err as { name?: string })?.name === 'AbortError') throw err;
          log.debug(`SoundCloud transcoding media URL resolve failed for ${idOrUrl}:`, err);
        }
      }
    }
    return null;
  }

  private async resolveTranscodingMediaUrl(
    transcodingUrl: string,
    trackAuthorization: string | undefined,
    signal?: AbortSignal,
  ): Promise<string | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const clientId = await this.getClientId(attempt > 0, signal);
      if (!clientId) return null;
      const u = new URL(transcodingUrl);
      u.searchParams.set('client_id', clientId);
      if (trackAuthorization) u.searchParams.set('track_authorization', trackAuthorization);
      const res = await this.fetchImpl(u.toString(), {
        headers: { 'User-Agent': SC_UA, Accept: 'application/json' },
        signal: withTimeoutSignal(signal, 5000),
      });
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        this.invalidateClientId();
        continue;
      }
      if (!res.ok) return null;
      const json = (await res.json()) as { url?: string };
      return typeof json.url === 'string' && /^https?:\/\//i.test(json.url) ? json.url : null;
    }
    return null;
  }
}
