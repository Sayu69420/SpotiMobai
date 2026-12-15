import { parseCanonicalTrackId, toCanonicalTrackId, type Track } from '@kaijin-re-zero/shared';
import {
  extractYoutubeVideoId,
  fastYoutubeSearch,
  fetchYoutubeArtistData,
  fetchYoutubeRelatedTracks,
  resolveYoutubeAudioStreamFast,
} from './fastYoutubeService';
import { createLogger } from './logger';
import { mobileFetch, withTimeoutSignal } from './net';
import {
  computeSafeStreamExpiry,
  type ArtistRemoteData,
  type PreferAudioFormat,
  type ProviderUrlResolution,
  type ResolvedAudioStream,
} from './types';

const log = createLogger('audio:youtube-provider');

const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function isYoutubeUrlString(input: string): boolean {
  try {
    const parsed = new URL(input.trim());
    const host = parsed.hostname.toLowerCase();
    return host === 'youtu.be' || host.endsWith('youtube.com');
  } catch {
    return false;
  }
}

function parseDurationTextMs(text: string | undefined | null): number {
  if (!text) return 0;
  const parts = text
    .trim()
    .split(':')
    .map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  return 0;
}

function readTextLike(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (!val || typeof val !== 'object') return '';
  const obj = val as { text?: unknown; simpleText?: unknown; content?: unknown; runs?: Array<{ text?: string }> };
  if (typeof obj.simpleText === 'string') return obj.simpleText.trim();
  if (typeof obj.text === 'string') return obj.text.trim();
  if (typeof obj.content === 'string') return obj.content.trim();
  if (Array.isArray(obj.runs)) return obj.runs.map((r) => r.text ?? '').join('').trim();
  return '';
}

function extractInitialData(html: string): unknown | null {
  const match =
    /var ytInitialData = (\{.+?\});<\/script>/.exec(html) ??
    /window\["ytInitialData"\] = (\{.+?\});/.exec(html) ??
    /ytInitialData"?\]?\s*=\s*(\{.+?\});\s*<\/script>/.exec(html);
  if (!match?.[1]) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function pickThumb(thumbnails: Array<{ url?: string; width?: number; height?: number }> | undefined, videoId: string): string {
  const sorted = [...(thumbnails ?? [])]
    .filter((t) => typeof t.url === 'string' && t.url.length > 0)
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  return sorted[0]?.url ?? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

/**
 * Mobile YouTube / YouTube Music provider using pure-fetch InnerTube + HTML endpoints
 * (no youtubei.js / Node dependencies).
 */
export class YoutubeProvider {
  private ready = false;

  isReady(): boolean {
    return this.ready;
  }

  async init(_timeoutMs = 3000): Promise<void> {
    // Pure-fetch provider: nothing to initialize; mark ready optimistically.
    this.ready = true;
  }

  async search(
    query: string,
    type: 'ytmusic' | 'youtube' = 'ytmusic',
    limit = 15,
    _signal?: AbortSignal,
  ): Promise<Track[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const clamped = Math.max(1, Math.min(50, limit));
    try {
      const results = await fastYoutubeSearch(trimmed, clamped, type);
      return results.map((t) => ({
        ...t,
        identifier: toCanonicalTrackId(type, t.identifier),
        source: type,
      }));
    } catch (err) {
      log.debug(`YouTube search failed for "${trimmed}":`, err);
      return [];
    }
  }

  async resolveAudioStream(
    videoId: string,
    opts: { preferFormat?: PreferAudioFormat; forceRefreshVisitorData?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<ResolvedAudioStream | null> {
    const actualId = extractYoutubeVideoId(videoId) ?? videoId;
    const resolved = await resolveYoutubeAudioStreamFast(actualId, {
      preferFormat: opts.preferFormat,
      forceRefreshVisitorData: opts.forceRefreshVisitorData,
    });
    if (signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (!resolved?.url) return null;
    const { expiresAt, upstreamExpiresAt } = computeSafeStreamExpiry(resolved.url);
    return {
      url: resolved.url,
      userAgent: resolved.userAgent,
      contentType: resolved.contentType,
      contentLength: resolved.contentLength,
      itag: resolved.itag,
      codec: resolved.codec,
      bitrateKbps: resolved.bitrateKbps,
      sampleRate: resolved.sampleRate,
      loudnessDb: resolved.loudnessDb ?? null,
      clientName: resolved.clientName,
      sourceProvider: 'innertube-fast',
      expiresAt,
      ...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
      cappedAt1MiB: resolved.cappedAt1MiB,
    };
  }

  private async resolvePlaylist(
    listId: string,
    source: 'ytmusic' | 'youtube',
    isMusicHost: boolean,
    signal?: AbortSignal,
  ): Promise<ProviderUrlResolution | null> {
    const url = isMusicHost
      ? `https://music.youtube.com/playlist?list=${encodeURIComponent(listId)}&hl=en&gl=US`
      : `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}&hl=en&gl=US`;
    const res = await mobileFetch(url, {
      headers: { 'User-Agent': WEB_UA, 'Accept-Language': 'en-US,en;q=0.9' },
      signal: withTimeoutSignal(signal, 8000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const data = extractInitialData(html) as Record<string, unknown> | null;
    if (!data) return null;

    let playlistName = 'YouTube Playlist';
    const tracks: Track[] = [];
    const seen = new Set<string>();

    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      const obj = node as Record<string, unknown>;
      if (obj.playlistHeaderRenderer) {
        const header = obj.playlistHeaderRenderer as { title?: unknown };
        const title = readTextLike(header.title);
        if (title) playlistName = title;
      }
      const pvr = obj.playlistVideoRenderer as
        | {
            videoId?: string;
            title?: unknown;
            shortBylineText?: unknown;
            longBylineText?: unknown;
            lengthText?: { simpleText?: string };
            thumbnail?: { thumbnails?: Array<{ url?: string; width?: number }> };
            isLive?: boolean;
          }
        | undefined;
      if (pvr?.videoId && /^[A-Za-z0-9_-]{11}$/.test(pvr.videoId) && tracks.length < 200) {
        const canonical = toCanonicalTrackId(source, pvr.videoId);
        if (!seen.has(canonical)) {
          seen.add(canonical);
          const title = readTextLike(pvr.title);
          if (title) {
            let author = readTextLike(pvr.shortBylineText) || readTextLike(pvr.longBylineText) || 'Unknown Artist';
            author = author.replace(/^by\s+/i, '');
            tracks.push({
              encoded: '',
              identifier: canonical,
              title,
              author,
              durationMs: parseDurationTextMs(pvr.lengthText?.simpleText),
              isStream: Boolean(pvr.isLive),
              isSeekable: !pvr.isLive,
              uri: isMusicHost
                ? `https://music.youtube.com/watch?v=${pvr.videoId}`
                : `https://www.youtube.com/watch?v=${pvr.videoId}`,
              artworkUrl: pickThumb(pvr.thumbnail?.thumbnails, pvr.videoId),
              source,
              isrc: null,
              album: null,
              artistBrowseId: null,
              localPath: null,
              requester: null,
            });
          }
        }
      }
      const mr = obj.musicResponsiveListItemRenderer as
        | {
            flexColumns?: Array<{ musicResponsiveListItemFlexColumnRenderer?: { text?: unknown } }>;
            fixedColumns?: Array<{ musicResponsiveListItemFlexColumnRenderer?: { text?: unknown } }>;
            thumbnail?: { musicThumbnailRenderer?: { thumbnail?: { thumbnails?: Array<{ url?: string; width?: number }> } } };
            playlistItemData?: { videoId?: string };
            navigationEndpoint?: {
              watchEndpoint?: { videoId?: string };
              browseEndpoint?: { browseId?: string };
            };
          }
        | undefined;
      if (mr && tracks.length < 200) {
        const videoId =
          mr.playlistItemData?.videoId ?? mr.navigationEndpoint?.watchEndpoint?.videoId ?? null;
        if (videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId)) {
          const canonical = toCanonicalTrackId('ytmusic', videoId);
          if (!seen.has(canonical)) {
            const title = readTextLike(mr.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text);
            if (title) {
              seen.add(canonical);
              const authorRaw =
                readTextLike(mr.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text) ||
                'Unknown Artist';
              const author = authorRaw.split(' • ')[0]?.trim() || 'Unknown Artist';
              let durationMs = 0;
              for (let i = (mr.fixedColumns?.length ?? 0) - 1; i >= 0; i -= 1) {
                const txt = readTextLike(
                  mr.fixedColumns?.[i]?.musicResponsiveListItemFlexColumnRenderer?.text,
                );
                const ms = parseDurationTextMs(txt);
                if (ms > 0) {
                  durationMs = ms;
                  break;
                }
              }
              tracks.push({
                encoded: '',
                identifier: canonical,
                title,
                author,
                durationMs,
                isStream: false,
                isSeekable: true,
                uri: `https://music.youtube.com/watch?v=${videoId}`,
                artworkUrl: pickThumb(
                  mr.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails,
                  videoId,
                ),
                source: 'ytmusic',
                isrc: null,
                album: null,
                artistBrowseId: null,
                localPath: null,
                requester: null,
              });
            }
          }
        }
      }
      for (const key of Object.keys(obj)) {
        if (key === 'playlistVideoRenderer' || key === 'musicResponsiveListItemRenderer') continue;
        walk(obj[key]);
      }
    };
    walk(data);

    if (tracks.length === 0) return null;
    return { source, loadType: 'playlist', playlistName, tracks };
  }

  async resolveUrl(url: string, signal?: AbortSignal): Promise<ProviderUrlResolution> {
    const trimmed = url.trim();
    const isMusicHost = /^https?:\/\/music\.youtube\.com/i.test(trimmed);
    const source: 'ytmusic' | 'youtube' = isMusicHost ? 'ytmusic' : 'youtube';

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      return { source, loadType: 'empty', playlistName: null, tracks: [] };
    }

    const listId = parsedUrl.searchParams.get('list');
    const videoId = extractYoutubeVideoId(trimmed);

    // 1. Playlist URL (/playlist?list=... or list without video id)
    if (listId && (parsedUrl.pathname.startsWith('/playlist') || !videoId)) {
      try {
        const playlist = await this.resolvePlaylist(listId, source, isMusicHost, signal);
        if (playlist) return playlist;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`YouTube playlist resolve failed for ${listId}:`, err);
      }
    }

    // 2. YT Music album browse URL
    const browseMatch = /^\/browse\/(MPREb_[A-Za-z0-9_-]+)/.exec(parsedUrl.pathname);
    if (browseMatch?.[1]) {
      try {
        const res = await mobileFetch(`https://music.youtube.com/browse/${browseMatch[1]}?hl=en&gl=US`, {
          headers: { 'User-Agent': WEB_UA, 'Accept-Language': 'en-US,en;q=0.9' },
          signal: withTimeoutSignal(signal, 8000),
        });
        if (res.ok) {
          const html = await res.text();
          const data = extractInitialData(html);
          const tracks: Track[] = [];
          const seen = new Set<string>();
          let albumTitle = 'YouTube Music Album';
          const walk = (node: unknown): void => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
              node.forEach(walk);
              return;
            }
            const obj = node as Record<string, unknown>;
            const header = obj.musicDetailHeaderRenderer as
              | { title?: unknown }
              | undefined;
            if (header?.title) {
              const t = readTextLike(header.title);
              if (t) albumTitle = t;
            }
            const mr = obj.musicResponsiveListItemRenderer as
              | {
                  flexColumns?: Array<{ musicResponsiveListItemFlexColumnRenderer?: { text?: unknown } }>;
                  fixedColumns?: Array<{ musicResponsiveListItemFlexColumnRenderer?: { text?: unknown } }>;
                  thumbnail?: {
                    musicThumbnailRenderer?: {
                      thumbnail?: { thumbnails?: Array<{ url?: string; width?: number }> };
                    };
                  };
                  playlistItemData?: { videoId?: string };
                  navigationEndpoint?: { watchEndpoint?: { videoId?: string } };
                }
              | undefined;
            const mrId =
              mr?.playlistItemData?.videoId ?? mr?.navigationEndpoint?.watchEndpoint?.videoId ?? null;
            if (mr && mrId && /^[A-Za-z0-9_-]{11}$/.test(mrId)) {
              const canonical = toCanonicalTrackId('ytmusic', mrId);
              if (!seen.has(canonical)) {
                const title = readTextLike(mr.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text);
                if (title) {
                  seen.add(canonical);
                  const author =
                    (readTextLike(mr.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text) || 'Unknown Artist')
                      .split(' • ')[0]
                      ?.trim() || 'Unknown Artist';
                  let durationMs = 0;
                  for (let i = (mr.fixedColumns?.length ?? 0) - 1; i >= 0; i -= 1) {
                    const ms = parseDurationTextMs(
                      readTextLike(mr.fixedColumns?.[i]?.musicResponsiveListItemFlexColumnRenderer?.text),
                    );
                    if (ms > 0) {
                      durationMs = ms;
                      break;
                    }
                  }
                  tracks.push({
                    encoded: '',
                    identifier: canonical,
                    title,
                    author,
                    durationMs,
                    isStream: false,
                    isSeekable: true,
                    uri: `https://music.youtube.com/watch?v=${mrId}`,
                    artworkUrl: pickThumb(
                      mr.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails,
                      mrId,
                    ),
                    source: 'ytmusic',
                    isrc: null,
                    album: albumTitle,
                    artistBrowseId: null,
                    localPath: null,
                    requester: null,
                  });
                }
              }
            }
            for (const key of Object.keys(obj)) {
              if (key === 'musicResponsiveListItemRenderer') continue;
              walk(obj[key]);
            }
          };
          walk(data);
          if (tracks.length > 0) {
            return { source: 'ytmusic', loadType: 'playlist', playlistName: albumTitle, tracks };
          }
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`YouTube Music album resolve failed for ${browseMatch[1]}:`, err);
      }
    }

    // 3. Single video URL — oEmbed + optional watch page metadata
    if (videoId) {
      try {
        const oembedRes = await mobileFetch(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
          { signal: withTimeoutSignal(signal, 4000) },
        );
        let title = 'YouTube Track';
        let author = 'Unknown Artist';
        let artworkUrl: string | null = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
        let durationMs = 0;
        let isStream = false;
        if (oembedRes.ok) {
          const meta = (await oembedRes.json()) as {
            title?: string;
            author_name?: string;
            thumbnail_url?: string;
          };
          title = meta.title?.trim() || title;
          author = meta.author_name?.trim() || author;
          artworkUrl = meta.thumbnail_url ?? artworkUrl;
        }
        // Best-effort watch page parse for duration / live status
        try {
          const watchRes = await mobileFetch(`https://www.youtube.com/watch?v=${videoId}&hl=en&gl=US`, {
            headers: { 'User-Agent': WEB_UA, 'Accept-Language': 'en-US,en;q=0.9' },
            signal: withTimeoutSignal(signal, 3500),
          });
          if (watchRes.ok) {
            const html = await watchRes.text();
            const durMatch = /"lengthSeconds":"(\d+)"/.exec(html);
            if (durMatch?.[1]) durationMs = Number.parseInt(durMatch[1], 10) * 1000;
            const liveMatch = /"isLiveContent":(true|false)/.exec(html);
            if (liveMatch?.[1] === 'true') isStream = true;
          }
        } catch {
          // ignore
        }
        return {
          source,
          loadType: 'track',
          playlistName: null,
          tracks: [
            {
              encoded: '',
              identifier: toCanonicalTrackId(source, videoId),
              title,
              author,
              durationMs,
              isStream,
              isSeekable: !isStream,
              uri: isMusicHost
                ? `https://music.youtube.com/watch?v=${videoId}`
                : `https://www.youtube.com/watch?v=${videoId}`,
              artworkUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
              source,
              isrc: null,
              album: null,
              artistBrowseId: null,
              localPath: null,
              requester: null,
            },
          ],
        };
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`YouTube video resolve failed for ${videoId}:`, err);
      }
    }

    return { source, loadType: 'empty', playlistName: null, tracks: [] };
  }

  async getUpNext(videoIdOrCanonical: string, limit = 12, _signal?: AbortSignal): Promise<Track[]> {
    const videoId = extractYoutubeVideoId(videoIdOrCanonical);
    if (!videoId) return [];
    try {
      return await fetchYoutubeRelatedTracks(videoId, limit);
    } catch (err) {
      log.debug(`YouTube related fetch failed for ${videoId}:`, err);
      return [];
    }
  }

  async getArtist(
    artistName: string,
    _browseId?: string | null,
    limit = 25,
    _signal?: AbortSignal,
  ): Promise<ArtistRemoteData> {
    const data = await fetchYoutubeArtistData(artistName, limit);
    return {
      browseId: null,
      imageUrl: data.imageUrl ?? null,
      bannerUrl: null,
      subscriberText: data.subscriberText ?? null,
      tracks: data.tracks,
      releases: data.releases,
    };
  }
}

export function canonicalYoutubeId(track: Pick<Track, 'identifier' | 'uri'>): string | null {
  const parsed = parseCanonicalTrackId(track.identifier);
  if (parsed.prefix === 'yt') return parsed.rawId;
  return extractYoutubeVideoId(track.uri ?? track.identifier);
}
