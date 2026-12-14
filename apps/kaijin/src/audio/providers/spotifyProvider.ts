import {
  parseCanonicalTrackId,
  sanitizeArtistName,
  sanitizeTrackTitle,
  toCanonicalTrackId,
  type SpotifyCredentialsResponse,
  type SpotifyMode,
  type Track,
} from '@kaijin-re-zero/shared';
import type { DbClient } from '../../db/client.js';
import type { SettingsRepository } from '../../db/repositories/settingsRepo.js';
import { createLogger } from '../../utils/logger.js';
import type { ProviderUrlResolution } from '../types.js';

const log = createLogger('audio:spotify-provider');

const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const SPOTIFY_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MIRROR_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const SETTING_CLIENT_ID = 'spotify_client_id';
const SETTING_CLIENT_SECRET = 'spotify_client_secret';

const VERSION_PENALTY_KEYWORDS = [
  'live',
  'cover',
  'karaoke',
  'instrumental',
  'slowed',
  'reverb',
  'sped up',
  'nightcore',
  '8d',
  'remix',
  'acoustic',
  'mashup',
  'reaction',
  'tutorial',
  'piano version',
] as const;

export interface SpotifyTrackMetadata {
  spotifyId: string;
  title: string;
  artist: string;
  durationMs: number;
  isrc?: string | null;
  album?: string | null;
  artworkUrl?: string | null;
}

export interface SpotifyMirrorMatch {
  spotifyId: string;
  ytVideoId: string;
  confidenceScore: number;
  matchedBy: 'cache' | 'isrc' | 'metadata';
}

export interface SpotifySearchResponse {
  tracks: Track[];
  needsSpotifyAuth: boolean;
}

export interface SpotifyProviderOptions {
  dbClient?: DbClient;
  settingsRepo?: SettingsRepository;
  envClientId?: string;
  envClientSecret?: string;
  fetchImpl?: typeof fetch;
}

interface ParsedSpotifyRef {
  type: 'track' | 'album' | 'playlist' | 'artist';
  id: string;
}

interface SpotifyApiImage {
  url?: string;
  width?: number;
  height?: number;
}

interface SpotifyApiTrack {
  id?: string;
  name?: string;
  duration_ms?: number;
  external_ids?: { isrc?: string };
  external_urls?: { spotify?: string };
  artists?: Array<{ id?: string; name?: string }>;
  album?: {
    name?: string;
    images?: SpotifyApiImage[];
  };
}

interface SpotifyEmbedEntity {
  type?: string;
  id?: string;
  uri?: string;
  name?: string;
  title?: string;
  duration?: number;
  artists?: Array<{ name?: string; uri?: string }>;
  visualIdentity?: { image?: Array<{ url?: string; maxWidth?: number }> };
  coverArt?: { sources?: Array<{ url?: string; width?: number }> };
  trackList?: Array<{
    uri?: string;
    uid?: string;
    title?: string;
    subtitle?: string;
    duration?: number;
  }>;
}

export function isSpotifyUrlString(input: string): boolean {
  const trimmed = input.trim();
  if (/^spotify:(?:track|album|playlist|artist):[A-Za-z0-9]+$/i.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === 'open.spotify.com' || host === 'play.spotify.com';
  } catch {
    return false;
  }
}

export function parseSpotifyUrlOrUri(input: string): ParsedSpotifyRef | null {
  const trimmed = input.trim();
  const uriMatch = /^spotify:(track|album|playlist|artist):([A-Za-z0-9]+)$/i.exec(trimmed);
  if (uriMatch) {
    return {
      type: uriMatch[1].toLowerCase() as ParsedSpotifyRef['type'],
      id: uriMatch[2],
    };
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'open.spotify.com' && host !== 'play.spotify.com') return null;
    // Handle optional locale prefix like /intl-en/track/<id> or /embed/track/<id>
    const match = /\/(track|album|playlist|artist)\/([A-Za-z0-9]+)/i.exec(parsed.pathname);
    if (match) {
      return {
        type: match[1].toLowerCase() as ParsedSpotifyRef['type'],
        id: match[2],
      };
    }
  } catch {
    // Ignore malformed URL
  }
  return null;
}

function normalizeTokens(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function tokenOverlapScore(a: string, b: string): number {
  const tokA = normalizeTokens(a);
  const tokB = normalizeTokens(b);
  if (tokA.length === 0 || tokB.length === 0) return 0;
  const setB = new Set(tokB);
  let hits = 0;
  for (const t of tokA) {
    if (setB.has(t)) hits += 1;
  }
  const recall = hits / tokA.length;
  const precision = hits / tokB.length;
  if (recall + precision === 0) return 0;
  return (2 * recall * precision) / (recall + precision);
}

/**
 * Pure, deterministic scorer for selecting the highest-accuracy YouTube Music audio mirror
 * for a Spotify track. Scores by title similarity, artist similarity, duration proximity
 * (±5-10s sweet spot), official YT Music / Topic preference, and version mismatch penalties
 * (penalizing live/cover/slowed/reverb/remix unless present in the source Spotify title).
 */
export function scoreMirrorCandidate(
  source: Pick<SpotifyTrackMetadata, 'title' | 'artist' | 'durationMs'>,
  candidate: Track,
  rankIndex = 0,
): number {
  const srcTitleClean = sanitizeTrackTitle(source.title, source.artist).toLowerCase();
  const candTitleClean = sanitizeTrackTitle(candidate.title, candidate.author).toLowerCase();
  const srcArtistClean = sanitizeArtistName(source.artist).toLowerCase();
  const candArtistClean = sanitizeArtistName(candidate.author).toLowerCase();
  const candRawTitleLower = candidate.title.toLowerCase();
  const srcRawTitleLower = source.title.toLowerCase();

  let score = 0;

  // 1. Title similarity (up to +40)
  const titleSim = tokenOverlapScore(srcTitleClean || source.title, candTitleClean || candidate.title);
  score += titleSim * 40;
  if (candTitleClean === srcTitleClean && srcTitleClean.length > 0) {
    score += 12;
  }

  // 2. Artist similarity (up to +30)
  const primarySrcArtist = srcArtistClean.split(/[,&]/)[0]?.trim() || srcArtistClean;
  const artistSim = Math.max(
    tokenOverlapScore(srcArtistClean, candArtistClean),
    tokenOverlapScore(primarySrcArtist, candArtistClean),
    candRawTitleLower.includes(primarySrcArtist) && primarySrcArtist.length >= 2 ? 0.6 : 0,
  );
  score += artistSim * 30;

  // 3. Duration proximity (crucial discriminator against intros/edits/extended mixes)
  if (source.durationMs > 0 && candidate.durationMs > 0) {
    const diffSec = Math.abs(source.durationMs - candidate.durationMs) / 1000;
    if (diffSec <= 3) {
      score += 35;
    } else if (diffSec <= 5) {
      score += 26;
    } else if (diffSec <= 10) {
      score += 12;
    } else if (diffSec <= 20) {
      score -= 10;
    } else if (diffSec <= 45) {
      score -= 30;
    } else {
      score -= 55;
    }
  }

  // 4. Official YT Music / Topic / VEVO channel preference
  if (candidate.source === 'ytmusic') {
    score += 14;
  }
  const rawAuthorLower = candidate.author.toLowerCase();
  if (rawAuthorLower.includes('- topic') || rawAuthorLower.includes('vevo')) {
    score += 10;
  }

  // 5. Version mismatch penalties (live / cover / slowed / reverb / remix / karaoke etc.)
  for (const kw of VERSION_PENALTY_KEYWORDS) {
    const inSource = srcRawTitleLower.includes(kw);
    const inCandidate = candRawTitleLower.includes(kw) || rawAuthorLower.includes(kw);
    if (inCandidate && !inSource) {
      score -= 42;
    }
  }

  // 6. Small tie-breaker favoring higher-ranked YT Music results
  score += Math.max(0, 4 - rankIndex * 0.6);

  return Math.round(score * 100) / 100;
}

function maskClientId(clientId: string | null): string | null {
  if (!clientId) return null;
  if (clientId.length <= 8) return `${clientId.slice(0, 2)}****`;
  return `${clientId.slice(0, 4)}…${clientId.slice(-4)}`;
}

function pickBestSpotifyImage(images?: SpotifyApiImage[]): string | null {
  if (!images || images.length === 0) return null;
  const sorted = [...images]
    .filter((i): i is { url: string; width?: number } => typeof i.url === 'string' && i.url.length > 0)
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  return sorted[0]?.url ?? null;
}

function mapApiTrack(item: SpotifyApiTrack, fallbackCover?: string | null, fallbackAlbum?: string | null): Track | null {
  const id = item.id?.trim();
  const title = item.name?.trim();
  if (!id || !title) return null;

  const artists = (item.artists ?? [])
    .map((a) => a.name?.trim())
    .filter((n): n is string => Boolean(n));

  return {
    encoded: '',
    identifier: toCanonicalTrackId('spotify', id),
    title,
    author: artists.length > 0 ? artists.join(', ') : 'Unknown Artist',
    durationMs: typeof item.duration_ms === 'number' && item.duration_ms > 0 ? Math.round(item.duration_ms) : 0,
    isStream: false,
    isSeekable: true,
    uri: item.external_urls?.spotify ?? `https://open.spotify.com/track/${id}`,
    artworkUrl: pickBestSpotifyImage(item.album?.images) ?? fallbackCover ?? null,
    source: 'spotify',
    isrc: item.external_ids?.isrc?.trim() || null,
    album: item.album?.name?.trim() ?? fallbackAlbum ?? null,
    artistBrowseId: null,
    localPath: null,
    requester: null,
  };
}

/**
 * Spotify metadata & audio-mirror provider:
 * - Zero-config public resolution of `open.spotify.com` track, album, playlist & artist links via embed/oEmbed.
 * - Optional user-configured Client Credentials OAuth in SQLite `app_settings` for full `/v1/search`, ISRCs, and unlimited playlists.
 * - High-accuracy YouTube Music mirror matching (ISRC first -> scored metadata + duration proximity) cached in SQLite `spotify_mirror_cache`.
 */
export class SpotifyProvider {
  private readonly fetchImpl: typeof fetch;
  private cachedToken: { accessToken: string; expiresAt: number } | null = null;
  private tokenInFlight: Promise<string | null> | null = null;
  private readonly trackMetaCache = new Map<string, SpotifyTrackMetadata>();

  constructor(private readonly options: SpotifyProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private getStoredCredentials(): { clientId: string; clientSecret: string } | null {
    const dbId = this.options.settingsRepo?.getAppSetting(SETTING_CLIENT_ID)?.trim() ?? '';
    const dbSecret = this.options.settingsRepo?.getAppSetting(SETTING_CLIENT_SECRET)?.trim() ?? '';
    if (dbId && dbSecret) {
      return { clientId: dbId, clientSecret: dbSecret };
    }
    const envId = (this.options.envClientId ?? process.env.SPOTIFY_CLIENT_ID ?? '').trim();
    const envSecret = (this.options.envClientSecret ?? process.env.SPOTIFY_CLIENT_SECRET ?? '').trim();
    if (envId && envSecret) {
      return { clientId: envId, clientSecret: envSecret };
    }
    return null;
  }

  isOAuthConfigured(): boolean {
    return this.getStoredCredentials() !== null;
  }

  getMode(): SpotifyMode {
    return this.isOAuthConfigured() ? 'oauth' : 'public';
  }

  getCredentialsStatus(): SpotifyCredentialsResponse {
    const creds = this.getStoredCredentials();
    return {
      configured: creds !== null,
      mode: creds ? 'oauth' : 'public',
      clientIdPreview: maskClientId(creds?.clientId ?? null),
    };
  }

  /**
   * Persists optional local Spotify Client ID & Client Secret in SQLite `app_settings`.
   * Never returns the secret back in any response.
   */
  setCredentials(clientId?: string, clientSecret?: string): SpotifyCredentialsResponse {
    if (!this.options.settingsRepo) {
      throw new Error('Settings repository is unavailable for saving Spotify credentials');
    }
    const cleanId = clientId?.trim();
    const cleanSecret = clientSecret?.trim();
    if (cleanId !== undefined) {
      if (cleanId === '') {
        this.options.settingsRepo.deleteAppSetting(SETTING_CLIENT_ID);
      } else {
        this.options.settingsRepo.setAppSetting(SETTING_CLIENT_ID, cleanId);
      }
    }
    if (cleanSecret !== undefined) {
      if (cleanSecret === '') {
        this.options.settingsRepo.deleteAppSetting(SETTING_CLIENT_SECRET);
      } else {
        this.options.settingsRepo.setAppSetting(SETTING_CLIENT_SECRET, cleanSecret);
      }
    }
    this.cachedToken = null;
    return this.getCredentialsStatus();
  }

  clearCredentials(): SpotifyCredentialsResponse {
    if (this.options.settingsRepo) {
      this.options.settingsRepo.deleteAppSetting(SETTING_CLIENT_ID);
      this.options.settingsRepo.deleteAppSetting(SETTING_CLIENT_SECRET);
    }
    this.cachedToken = null;
    return this.getCredentialsStatus();
  }

  private async getAccessToken(signal?: AbortSignal): Promise<string | null> {
    const creds = this.getStoredCredentials();
    if (!creds) return null;

    if (this.cachedToken && this.cachedToken.expiresAt > Date.now() + 60_000) {
      return this.cachedToken.accessToken;
    }
    if (this.tokenInFlight) {
      return this.tokenInFlight;
    }

    const work: Promise<string | null> = (async (): Promise<string | null> => {
      try {
        const basicAuth = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');
        const res = await this.fetchImpl(SPOTIFY_TOKEN_URL, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'grant_type=client_credentials',
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(6000)])
            : AbortSignal.timeout(6000),
        });

        if (!res.ok) {
          log.warn(`Spotify OAuth token request failed with HTTP ${res.status}`);
          return null;
        }
        const json = (await res.json()) as { access_token?: string; expires_in?: number };
        if (!json.access_token) return null;

        const expiresInSec = typeof json.expires_in === 'number' ? json.expires_in : 3600;
        this.cachedToken = {
          accessToken: json.access_token,
          expiresAt: Date.now() + expiresInSec * 1000,
        };
        return json.access_token;
      } catch (err) {
        log.debug('Spotify OAuth token fetch failed:', err);
        return null;
      }
    })();

    this.tokenInFlight = work;
    work.finally(() => {
      if (this.tokenInFlight === work) {
        this.tokenInFlight = null;
      }
    });
    return work;
  }

  private async apiGet<T>(endpoint: string, token: string, signal?: AbortSignal): Promise<T> {
    const url = endpoint.startsWith('http') ? endpoint : `${SPOTIFY_API_BASE}${endpoint}`;
    const res = await this.fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(6000)])
        : AbortSignal.timeout(6000),
    });
    if (res.status === 401) {
      this.cachedToken = null;
    }
    if (!res.ok) {
      throw new Error(`Spotify Web API returned HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  rememberTrackMetadata(track: Track): void {
    const parsed = parseCanonicalTrackId(track.identifier);
    if (parsed.prefix !== 'sp' || !parsed.rawId) return;
    this.trackMetaCache.set(parsed.rawId, {
      spotifyId: parsed.rawId,
      title: track.title,
      artist: track.author,
      durationMs: track.durationMs,
      isrc: track.isrc ?? null,
      album: track.album ?? null,
      artworkUrl: track.artworkUrl ?? null,
    });
  }

  /**
   * Keyword search on Spotify.
   * Uses Client Credentials OAuth `/v1/search` when configured; otherwise signals `needsSpotifyAuth: true`
   * while keeping pasted Spotify URLs 100% functional zero-config.
   */
  async search(query: string, limit = 15, signal?: AbortSignal): Promise<SpotifySearchResponse> {
    const trimmed = query.trim();
    if (!trimmed) return { tracks: [], needsSpotifyAuth: false };

    if (isSpotifyUrlString(trimmed)) {
      const resolved = await this.resolveUrl(trimmed, signal);
      return { tracks: resolved.tracks, needsSpotifyAuth: false };
    }

    const token = await this.getAccessToken(signal);
    if (!token) {
      return { tracks: [], needsSpotifyAuth: true };
    }

    const clamped = Math.max(1, Math.min(50, limit));
    const data = await this.apiGet<{ tracks?: { items?: SpotifyApiTrack[] } }>(
      `/search?q=${encodeURIComponent(trimmed)}&type=track&limit=${clamped}`,
      token,
      signal,
    );

    const tracks: Track[] = [];
    for (const item of data.tracks?.items ?? []) {
      const mapped = mapApiTrack(item);
      if (mapped) {
        this.rememberTrackMetadata(mapped);
        tracks.push(mapped);
      }
    }

    return { tracks, needsSpotifyAuth: false };
  }

  /**
   * Resolves any `open.spotify.com` or `spotify:` track, album, playlist, or artist URL.
   * Works 100% zero-config via Spotify embed JSON / oEmbed, and upgrades to Spotify Web API
   * (with exact ISRCs and full pagination) when OAuth credentials are configured.
   */
  async resolveUrl(url: string, signal?: AbortSignal): Promise<ProviderUrlResolution> {
    const ref = parseSpotifyUrlOrUri(url);
    if (!ref) {
      return { source: 'spotify', loadType: 'empty', playlistName: null, tracks: [] };
    }

    // 1. OAuth Web API path when configured (exact ISRCs & unlimited playlists)
    const token = await this.getAccessToken(signal);
    if (token) {
      try {
        const apiRes = await this.resolveViaWebApi(ref, token, signal);
        if (apiRes.tracks.length > 0) {
          for (const t of apiRes.tracks) this.rememberTrackMetadata(t);
          return apiRes;
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`Spotify Web API resolve failed for ${ref.type}/${ref.id}, falling back to public embed:`, err);
      }
    }

    // 2. Zero-config public Spotify embed __NEXT_DATA__ resolution
    try {
      const embedRes = await this.resolveViaPublicEmbed(ref, signal);
      if (embedRes.tracks.length > 0) {
        for (const t of embedRes.tracks) this.rememberTrackMetadata(t);
        return embedRes;
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      log.debug(`Spotify embed resolve failed for ${ref.type}/${ref.id}, falling back to oEmbed:`, err);
    }

    // 3. Final public oEmbed fallback (single track title + artwork)
    if (ref.type === 'track') {
      try {
        const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${ref.id}`)}`;
        const res = await this.fetchImpl(oembedUrl, {
          headers: { 'User-Agent': SPOTIFY_UA },
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
            : AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const data = (await res.json()) as { title?: string; thumbnail_url?: string };
          const rawTitle = data.title?.trim();
          if (rawTitle) {
            const track: Track = {
              encoded: '',
              identifier: toCanonicalTrackId('spotify', ref.id),
              title: rawTitle,
              author: 'Unknown Artist',
              durationMs: 0,
              isStream: false,
              isSeekable: true,
              uri: `https://open.spotify.com/track/${ref.id}`,
              artworkUrl: data.thumbnail_url ?? null,
              source: 'spotify',
              isrc: null,
              album: null,
              artistBrowseId: null,
              localPath: null,
              requester: null,
            };
            this.rememberTrackMetadata(track);
            return {
              source: 'spotify',
              loadType: 'track',
              playlistName: null,
              tracks: [track],
            };
          }
        }
      } catch {
        // Ignore oEmbed failure
      }
    }

    return { source: 'spotify', loadType: 'empty', playlistName: null, tracks: [] };
  }

  private async resolveViaWebApi(
    ref: ParsedSpotifyRef,
    token: string,
    signal?: AbortSignal,
  ): Promise<ProviderUrlResolution> {
    if (ref.type === 'track') {
      const data = await this.apiGet<SpotifyApiTrack>(`/tracks/${ref.id}`, token, signal);
      const track = mapApiTrack(data);
      return {
        source: 'spotify',
        loadType: track ? 'track' : 'empty',
        playlistName: null,
        tracks: track ? [track] : [],
      };
    }

    if (ref.type === 'album') {
      const album = await this.apiGet<{
        name?: string;
        images?: SpotifyApiImage[];
        tracks?: { items?: SpotifyApiTrack[]; next?: string | null };
      }>(`/albums/${ref.id}`, token, signal);
      const cover = pickBestSpotifyImage(album.images);
      const albumName = album.name?.trim() || 'Spotify Album';
      const tracks: Track[] = [];
      for (const item of album.tracks?.items ?? []) {
        const mapped = mapApiTrack(item, cover, albumName);
        if (mapped) tracks.push(mapped);
      }
      let nextUrl = album.tracks?.next ?? null;
      let pages = 0;
      while (nextUrl && pages < 4 && tracks.length < 200) {
        const page = await this.apiGet<{ items?: SpotifyApiTrack[]; next?: string | null }>(
          nextUrl,
          token,
          signal,
        );
        for (const item of page.items ?? []) {
          const mapped = mapApiTrack(item, cover, albumName);
          if (mapped) tracks.push(mapped);
        }
        nextUrl = page.next ?? null;
        pages += 1;
      }
      return {
        source: 'spotify',
        loadType: tracks.length > 0 ? 'playlist' : 'empty',
        playlistName: albumName,
        tracks,
      };
    }

    if (ref.type === 'playlist') {
      const pl = await this.apiGet<{
        name?: string;
        images?: SpotifyApiImage[];
        tracks?: {
          items?: Array<{ track?: SpotifyApiTrack | null }>;
          next?: string | null;
        };
      }>(`/playlists/${ref.id}`, token, signal);
      const cover = pickBestSpotifyImage(pl.images);
      const playlistName = pl.name?.trim() || 'Spotify Playlist';
      const tracks: Track[] = [];
      for (const entry of pl.tracks?.items ?? []) {
        if (!entry.track) continue;
        const mapped = mapApiTrack(entry.track, cover);
        if (mapped) tracks.push(mapped);
      }
      let nextUrl = pl.tracks?.next ?? null;
      let pages = 0;
      while (nextUrl && pages < 5 && tracks.length < 300) {
        const page = await this.apiGet<{
          items?: Array<{ track?: SpotifyApiTrack | null }>;
          next?: string | null;
        }>(nextUrl, token, signal);
        for (const entry of page.items ?? []) {
          if (!entry.track) continue;
          const mapped = mapApiTrack(entry.track, cover);
          if (mapped) tracks.push(mapped);
        }
        nextUrl = page.next ?? null;
        pages += 1;
      }
      return {
        source: 'spotify',
        loadType: tracks.length > 0 ? 'playlist' : 'empty',
        playlistName,
        tracks,
      };
    }

    // Artist top tracks
    const artist = await this.apiGet<{ name?: string; images?: SpotifyApiImage[] }>(
      `/artists/${ref.id}`,
      token,
      signal,
    );
    const top = await this.apiGet<{ tracks?: SpotifyApiTrack[] }>(
      `/artists/${ref.id}/top-tracks?market=US`,
      token,
      signal,
    );
    const cover = pickBestSpotifyImage(artist.images);
    const tracks = (top.tracks ?? [])
      .map((t) => mapApiTrack(t, cover))
      .filter((t): t is Track => t !== null);
    return {
      source: 'spotify',
      loadType: tracks.length > 0 ? 'playlist' : 'empty',
      playlistName: artist.name?.trim() || 'Spotify Artist',
      tracks,
    };
  }

  private async resolveViaPublicEmbed(
    ref: ParsedSpotifyRef,
    signal?: AbortSignal,
  ): Promise<ProviderUrlResolution> {
    const embedUrl = `https://open.spotify.com/embed/${ref.type}/${ref.id}`;
    const res = await this.fetchImpl(embedUrl, {
      headers: {
        'User-Agent': SPOTIFY_UA,
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(6000)])
        : AbortSignal.timeout(6000),
    });

    if (!res.ok) {
      throw new Error(`Spotify embed returned HTTP ${res.status}`);
    }

    const html = await res.text();
    const match = /<script id="__NEXT_DATA__"[^>]*>([\s\S]+?)<\/script>/.exec(html);
    if (!match?.[1]) {
      return { source: 'spotify', loadType: 'empty', playlistName: null, tracks: [] };
    }

    const nextData = JSON.parse(match[1]) as {
      props?: { pageProps?: { state?: { data?: { entity?: SpotifyEmbedEntity } } } };
    };
    const entity = nextData?.props?.pageProps?.state?.data?.entity;
    if (!entity) {
      return { source: 'spotify', loadType: 'empty', playlistName: null, tracks: [] };
    }

    const coverImages =
      entity.visualIdentity?.image?.map((i) => ({ url: i.url, width: i.maxWidth })) ??
      entity.coverArt?.sources?.map((s) => ({ url: s.url, width: s.width })) ??
      [];
    const entityCover = pickBestSpotifyImage(coverImages);

    if (ref.type === 'track') {
      const title = (entity.name ?? entity.title ?? '').trim();
      if (!title) {
        return { source: 'spotify', loadType: 'empty', playlistName: null, tracks: [] };
      }
      const author =
        entity.artists?.map((a) => a.name?.trim()).filter(Boolean).join(', ') || 'Unknown Artist';
      const durationMs =
        typeof entity.duration === 'number' && entity.duration > 0
          ? Math.round(entity.duration)
          : 0;
      const trackId = entity.id?.trim() || ref.id;

      return {
        source: 'spotify',
        loadType: 'track',
        playlistName: null,
        tracks: [
          {
            encoded: '',
            identifier: toCanonicalTrackId('spotify', trackId),
            title,
            author,
            durationMs,
            isStream: false,
            isSeekable: true,
            uri: `https://open.spotify.com/track/${trackId}`,
            artworkUrl: entityCover,
            source: 'spotify',
            isrc: null,
            album: null,
            artistBrowseId: null,
            localPath: null,
            requester: null,
          },
        ],
      };
    }

    // Album / Playlist / Artist embed trackList
    const entityName = (entity.name ?? entity.title ?? `Spotify ${ref.type}`).trim();
    const tracks: Track[] = [];
    for (const item of entity.trackList ?? []) {
      const itemTitle = item.title?.trim();
      if (!itemTitle) continue;
      const uriMatch = /spotify:track:([A-Za-z0-9]+)/i.exec(item.uri ?? '');
      const trackId = uriMatch?.[1] ?? item.uid?.trim();
      if (!trackId) continue;
      const author = item.subtitle?.trim() || (ref.type === 'artist' ? entityName : 'Unknown Artist');
      const durationMs =
        typeof item.duration === 'number' && item.duration > 0 ? Math.round(item.duration) : 0;

      tracks.push({
        encoded: '',
        identifier: toCanonicalTrackId('spotify', trackId),
        title: itemTitle,
        author,
        durationMs,
        isStream: false,
        isSeekable: true,
        uri: `https://open.spotify.com/track/${trackId}`,
        artworkUrl: entityCover,
        source: 'spotify',
        isrc: null,
        album: ref.type === 'album' ? entityName : null,
        artistBrowseId: null,
        localPath: null,
        requester: null,
      });
    }

    return {
      source: 'spotify',
      loadType: tracks.length > 0 ? 'playlist' : 'empty',
      playlistName: entityName,
      tracks,
    };
  }

  /**
   * Reads a cached Spotify -> YouTube Music mirror video ID from SQLite `spotify_mirror_cache`.
   */
  getCachedMirror(spotifyId: string): SpotifyMirrorMatch | null {
    if (!this.options.dbClient) return null;
    try {
      const row = this.options.dbClient.sqlite
        .prepare<
          [string],
          { spotify_id: string; yt_video_id: string; confidence_score: number; expires_at: number }
        >(
          `SELECT spotify_id, yt_video_id, confidence_score, expires_at
           FROM spotify_mirror_cache
           WHERE spotify_id = ?
           LIMIT 1`,
        )
        .get(spotifyId);
      if (!row || row.expires_at <= Date.now()) return null;
      return {
        spotifyId: row.spotify_id,
        ytVideoId: row.yt_video_id,
        confidenceScore: row.confidence_score,
        matchedBy: 'cache',
      };
    } catch {
      return null;
    }
  }

  saveCachedMirror(
    meta: SpotifyTrackMetadata,
    ytVideoId: string,
    confidenceScore: number,
  ): void {
    if (!this.options.dbClient) return;
    const now = Date.now();
    try {
      this.options.dbClient.sqlite
        .prepare(
          `INSERT INTO spotify_mirror_cache (
             spotify_id,
             isrc,
             yt_video_id,
             confidence_score,
             title,
             artist,
             duration_ms,
             created_at,
             expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(spotify_id) DO UPDATE SET
             isrc = COALESCE(excluded.isrc, spotify_mirror_cache.isrc),
             yt_video_id = excluded.yt_video_id,
             confidence_score = excluded.confidence_score,
             title = excluded.title,
             artist = excluded.artist,
             duration_ms = excluded.duration_ms,
             created_at = excluded.created_at,
             expires_at = excluded.expires_at`,
        )
        .run(
          meta.spotifyId,
          meta.isrc ?? null,
          ytVideoId,
          confidenceScore,
          meta.title,
          meta.artist,
          Math.max(0, Math.round(meta.durationMs || 0)),
          new Date(now).toISOString(),
          now + MIRROR_CACHE_TTL_MS,
        );
    } catch (err) {
      log.debug(`Failed writing spotify_mirror_cache for ${meta.spotifyId}:`, err);
    }
  }

  /**
   * Resolves a Spotify track ID / metadata to its best YouTube Music mirror video ID.
   * Order: SQLite `spotify_mirror_cache` -> ISRC search -> scored `"artist - title"` match.
   */
  async resolveMirrorVideoId(
    spotifyIdOrUrl: string,
    searchYoutube: (query: string, limit: number, signal?: AbortSignal) => Promise<Track[]>,
    opts: {
      trackHint?: Partial<Pick<Track, 'title' | 'author' | 'durationMs' | 'isrc'>>;
      bypassCache?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<SpotifyMirrorMatch | null> {
    const parsedCanonical = parseCanonicalTrackId(spotifyIdOrUrl);
    const parsedUrl = parseSpotifyUrlOrUri(spotifyIdOrUrl);
    const spotifyId =
      parsedCanonical.prefix === 'sp'
        ? parsedCanonical.rawId
        : parsedUrl?.type === 'track'
          ? parsedUrl.id
          : spotifyIdOrUrl.trim();

    if (!spotifyId) return null;

    if (!opts.bypassCache) {
      const cached = this.getCachedMirror(spotifyId);
      if (cached) return cached;
    }

    // Gather track metadata (hint -> in-memory cache -> resolveUrl)
    let meta: SpotifyTrackMetadata | null = null;
    const cachedMeta = this.trackMetaCache.get(spotifyId);
    if (opts.trackHint?.title && opts.trackHint?.author) {
      meta = {
        spotifyId,
        title: opts.trackHint.title,
        artist: opts.trackHint.author,
        durationMs: opts.trackHint.durationMs ?? cachedMeta?.durationMs ?? 0,
        isrc: opts.trackHint.isrc ?? cachedMeta?.isrc ?? null,
      };
    } else if (cachedMeta) {
      meta = cachedMeta;
    } else {
      const resolved = await this.resolveUrl(`https://open.spotify.com/track/${spotifyId}`, opts.signal);
      const first = resolved.tracks[0];
      if (first) {
        meta = {
          spotifyId,
          title: first.title,
          artist: first.author,
          durationMs: first.durationMs,
          isrc: first.isrc ?? null,
          album: first.album ?? null,
          artworkUrl: first.artworkUrl ?? null,
        };
      }
    }

    if (!meta) return null;

    // 1. Exact ISRC lookup on YouTube Music first!
    if (meta.isrc) {
      try {
        const isrcCandidates = await searchYoutube(`"${meta.isrc}"`, 5, opts.signal);
        if (isrcCandidates.length > 0) {
          let bestCandidate: Track | null = null;
          let bestScore = -Infinity;
          isrcCandidates.forEach((cand, idx) => {
            const score = scoreMirrorCandidate(meta!, cand, idx) + 25;
            if (score > bestScore) {
              bestScore = score;
              bestCandidate = cand;
            }
          });
          if (bestCandidate) {
            const ytVideoId = parseCanonicalTrackId((bestCandidate as Track).identifier).rawId;
            if (ytVideoId) {
              this.saveCachedMirror(meta, ytVideoId, bestScore);
              return {
                spotifyId,
                ytVideoId,
                confidenceScore: bestScore,
                matchedBy: 'isrc',
              };
            }
          }
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`ISRC mirror search failed for ${meta.isrc}:`, err);
      }
    }

    // 2. Metadata search: "<artist> - <title>" scored by duration proximity + official preference
    const cleanArtist = sanitizeArtistName(meta.artist);
    const cleanTitle = sanitizeTrackTitle(meta.title, meta.artist);
    const query =
      cleanArtist && cleanArtist !== 'Unknown Artist'
        ? `${cleanArtist} - ${cleanTitle}`
        : cleanTitle;

    const candidates = await searchYoutube(query, 8, opts.signal);
    if (candidates.length === 0) return null;

    let bestTrack: Track = candidates[0];
    let bestScore = -Infinity;

    candidates.forEach((cand, idx) => {
      const s = scoreMirrorCandidate(meta!, cand, idx);
      if (s > bestScore) {
        bestScore = s;
        bestTrack = cand;
      }
    });

    const ytVideoId = parseCanonicalTrackId(bestTrack.identifier).rawId;
    if (!ytVideoId) return null;

    this.saveCachedMirror(meta, ytVideoId, bestScore);
    return {
      spotifyId,
      ytVideoId,
      confidenceScore: bestScore,
      matchedBy: 'metadata',
    };
  }
}
