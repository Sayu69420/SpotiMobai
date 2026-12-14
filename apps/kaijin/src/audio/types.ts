import type { SearchSource, Track } from '@kaijin-re-zero/shared';

export type PreferAudioFormat = 'opus' | 'aac';

/**
 * Resolved direct HTTP(S) audio stream descriptor returned by providers and AudioSourceService.
 * Never persisted to SQLite (short-lived in-memory cache only, expiring 15m before `expire=`).
 */
export interface ResolvedAudioStream {
  url: string;
  userAgent: string;
  headers?: Record<string, string>;
  contentType: string;
  contentLength?: number;
  itag?: number;
  codec?: string;
  bitrateKbps?: number;
  sampleRate?: number;
  loudnessDb?: number | null;
  clientName?: string;
  sourceProvider: 'youtubei' | 'innertube-fast' | 'soundcloud' | 'yt-dlp' | 'direct';
  isHls?: boolean;
  /** Epoch ms when this cached URL should be considered expired (15m before upstream `expire=`). */
  expiresAt: number;
  /** Original upstream expire timestamp in epoch ms, if parsed from query params. */
  upstreamExpiresAt?: number;
  cappedAt1MiB?: boolean;
}

export interface ResolveStreamOptions {
  preferFormat?: PreferAudioFormat;
  bypassCache?: boolean;
  forceYtDlp?: boolean;
  forceRefreshVisitorData?: boolean;
  /** Track hints used for Spotify -> YouTube Music mirroring when resolving `sp:` tracks. */
  trackHint?: Partial<Pick<Track, 'identifier' | 'title' | 'author' | 'durationMs' | 'isrc' | 'uri' | 'source'>>;
}

export interface ArtistRemoteTrack {
  track: Track;
  viewCount: number | null;
  publishedLabel: string | null;
  publishedDaysAgo: number | null;
}

export interface ArtistRemoteRelease {
  id: string;
  title: string;
  subtitle: string | null;
  artworkUrl: string | null;
  url: string | null;
  trackCount: number | null;
}

export interface ArtistRemoteData {
  browseId: string | null;
  imageUrl: string | null;
  bannerUrl: string | null;
  subscriberText: string | null;
  tracks: ArtistRemoteTrack[];
  releases: ArtistRemoteRelease[];
}

export interface ProviderUrlResolution {
  source: SearchSource;
  loadType: 'track' | 'playlist' | 'empty';
  playlistName: string | null;
  tracks: Track[];
}

/**
 * Default stream URL cache lifetime when no `expire=` parameter is present in the URL.
 */
export const DEFAULT_STREAM_TTL_MS = 25 * 60 * 1000;

/**
 * Safety buffer subtracted from upstream `expire=` timestamps so cached URLs are refreshed
 * well before YouTube/CDN signatures expire.
 */
export const STREAM_EXPIRE_SAFETY_BUFFER_MS = 15 * 60 * 1000;

/**
 * Minimum cache TTL when an `expire=` timestamp is valid and in the future.
 */
export const MIN_STREAM_TTL_MS = 60 * 1000;

/**
 * Parses an upstream `expire=<unix_seconds>` parameter from a resolved stream URL
 * and computes a safe local cache expiry (`expire - 15 minutes`).
 */
export function computeSafeStreamExpiry(
  streamUrl: string,
  nowMs: number = Date.now(),
  fallbackTtlMs: number = DEFAULT_STREAM_TTL_MS,
): { expiresAt: number; upstreamExpiresAt?: number } {
  try {
    const parsed = new URL(streamUrl);
    const expireRaw =
      parsed.searchParams.get('expire') ??
      parsed.searchParams.get('expires') ??
      parsed.searchParams.get('exp') ??
      parsed.searchParams.get('Expires');
    if (expireRaw && /^\d+$/.test(expireRaw)) {
      const expireSec = Number.parseInt(expireRaw, 10);
      if (Number.isSafeInteger(expireSec) && expireSec > 1_000_000_000) {
        const upstreamExpiresAt = expireSec * 1000;
        const safeExpiresAt = upstreamExpiresAt - STREAM_EXPIRE_SAFETY_BUFFER_MS;
        return {
          expiresAt: Math.max(nowMs + MIN_STREAM_TTL_MS, safeExpiresAt),
          upstreamExpiresAt,
        };
      }
    }
  } catch {
    // Malformed URL — use fallback TTL
  }
  return { expiresAt: nowMs + fallbackTtlMs };
}
