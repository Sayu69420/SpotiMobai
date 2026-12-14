import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import type { LavalinkStatusState, SearchSource, Track } from '@kaijin-re-zero/shared';
import type { KaijinConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('audio:lavalink-rest');

export interface LavalinkStats {
  players: number;
  playingPlayers: number;
  uptime: number;
  memory: {
    free: number;
    used: number;
    allocated: number;
    reservable: number;
  };
  cpu: {
    cores: number;
    systemLoad: number;
    lavalinkLoad: number;
  };
}

export interface LavalinkStatusSnapshot {
  state: LavalinkStatusState;
  pingMs: number;
  version: string | null;
  attempt: number;
  lastError: string | null;
}

export interface LavalinkTrackInfo {
  identifier: string;
  isSeekable: boolean;
  author: string;
  length: number;
  isStream: boolean;
  position: number;
  title: string;
  uri?: string | null;
  artworkUrl?: string | null;
  isrc?: string | null;
  sourceName: string;
}

export interface LavalinkRawTrack {
  encoded: string;
  info: LavalinkTrackInfo;
  pluginInfo?: Record<string, unknown>;
  userData?: Record<string, unknown>;
}

export interface LavalinkLoadResult {
  loadType: 'track' | 'playlist' | 'search' | 'empty' | 'error';
  playlistName: string | null;
  tracks: Track[];
  errorMessage?: string;
}

export interface LavalinkRestClientEvents {
  connect: [version: string];
  disconnect: [reason: string];
  statusChange: [status: LavalinkStatusSnapshot];
}

function mapSourceName(raw: string | undefined, uri: string | null): SearchSource {
  const s = (raw ?? '').toLowerCase();
  if (s === 'local') return 'local';
  if (s === 'youtubemusic' || s === 'ytmusic') return 'ytmusic';
  if (s === 'youtube') return 'youtube';
  if (s === 'spotify') return 'spotify';
  if (s === 'soundcloud') return 'soundcloud';
  if (s === 'bandcamp') return 'bandcamp';
  if (uri && /^https?:\/\//i.test(uri)) return 'url';
  return 'youtube';
}

function toSearchPrefix(source?: SearchSource): string {
  switch (source) {
    case 'ytmusic':
      return 'ytmsearch:';
    case 'spotify':
      return 'spsearch:';
    case 'soundcloud':
      return 'scsearch:';
    case 'bandcamp':
      return 'bcsearch:';
    case 'youtube':
    default:
      return 'ytsearch:';
  }
}

export function mapRawLavalinkTrack(raw: LavalinkRawTrack): Track {
  const info = raw.info;
  const identifier = info.identifier || '';
  const uri = info.uri ?? null;
  const source = mapSourceName(info.sourceName, uri);

  let artworkUrl =
    info.artworkUrl ??
    (typeof raw.pluginInfo?.artworkUrl === 'string' ? raw.pluginInfo.artworkUrl : null) ??
    null;

  if (
    !artworkUrl &&
    (source === 'youtube' || source === 'ytmusic') &&
    /^[A-Za-z0-9_-]{11}$/.test(identifier)
  ) {
    artworkUrl = `https://i.ytimg.com/vi/${identifier}/maxresdefault.jpg`;
  }

  return {
    queueItemId: crypto.randomUUID(),
    encoded: raw.encoded ?? '',
    identifier,
    title: info.title || 'Unknown Title',
    author: info.author || 'Unknown Artist',
    durationMs: Math.max(0, Math.round(info.length ?? 0)),
    isStream: Boolean(info.isStream),
    isSeekable: info.isSeekable !== false && !info.isStream,
    uri,
    artworkUrl,
    source,
    isrc: info.isrc ?? null,
    localPath: null,
    requester: null,
  };
}

/**
 * Lightweight standalone Lavalink v4 REST client.
 * Communicates strictly over HTTP to the local bundled Lavalink node for track
 * search/resolution, playlist expansion, health checks, and JVM stats.
 */
export class LavalinkRestClient extends EventEmitter<LavalinkRestClientEvents> {
  private readonly baseUrl: string;
  private readonly password: string;
  private state: LavalinkStatusState = 'starting';
  private version: string | null = null;
  private pingMs = 0;
  private attempt = 0;
  private lastError: string | null = null;
  private latestStats: LavalinkStats | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(config: Pick<KaijinConfig, 'lavalinkHost' | 'lavalinkPort' | 'lavalinkPassword' | 'lavalinkSecure'>) {
    super();
    const proto = config.lavalinkSecure ? 'https' : 'http';
    this.baseUrl = `${proto}://${config.lavalinkHost}:${config.lavalinkPort}`;
    this.password = config.lavalinkPassword;
  }

  private headers(): Record<string, string> {
    return {
      Authorization: this.password,
      Accept: 'application/json',
    };
  }

  private setStatus(
    state: LavalinkStatusState,
    extra: Partial<Pick<LavalinkStatusSnapshot, 'pingMs' | 'version' | 'attempt' | 'lastError'>> = {},
  ): void {
    const prev = this.state;
    this.state = state;
    if (extra.pingMs !== undefined) this.pingMs = extra.pingMs;
    if (extra.version !== undefined) this.version = extra.version;
    if (extra.attempt !== undefined) this.attempt = extra.attempt;
    if (extra.lastError !== undefined) this.lastError = extra.lastError;

    const snap = this.getStatus();
    if (prev !== state || extra.lastError !== undefined) {
      this.emit('statusChange', snap);
    }
    if (prev !== 'connected' && state === 'connected' && this.version) {
      this.emit('connect', this.version);
    }
    if (prev === 'connected' && state !== 'connected') {
      this.emit('disconnect', this.lastError ?? 'Lavalink connection lost');
    }
  }

  getStatus(): LavalinkStatusSnapshot {
    return {
      state: this.state,
      pingMs: this.pingMs,
      version: this.version,
      attempt: this.attempt,
      lastError: this.lastError,
    };
  }

  isConnected(): boolean {
    return this.state === 'connected';
  }

  getStats(): LavalinkStats | null {
    return this.latestStats;
  }

  getPingMs(): number {
    return this.pingMs;
  }

  getVersionString(): string | null {
    return this.version;
  }

  startHealthLoop(): void {
    if (this.timer) return;
    this.stopped = false;
    this.setStatus('connecting', { attempt: 0, lastError: null });
    void this.pollOnce();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async checkHealth(): Promise<boolean> {
    const startedAt = Date.now();
    try {
      const res = await fetch(`${this.baseUrl}/version`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        const msg = res.status === 401 ? 'Lavalink rejected authorization password' : `HTTP ${res.status}`;
        this.attempt += 1;
        this.setStatus(this.attempt >= 2 ? 'retrying' : 'connecting', {
          attempt: this.attempt,
          lastError: msg,
        });
        return false;
      }
      const version = (await res.text()).trim();
      const pingMs = Math.max(0, Date.now() - startedAt);
      this.attempt = 0;
      this.setStatus('connected', {
        version: version || '4.x',
        pingMs,
        attempt: 0,
        lastError: null,
      });

      // Fetch JVM memory & CPU telemetry non-fatally
      void this.refreshStats();
      return true;
    } catch (err) {
      this.attempt += 1;
      const msg = err instanceof Error ? err.message : 'Unable to reach local Lavalink';
      this.setStatus(this.attempt >= 2 ? 'retrying' : 'connecting', {
        attempt: this.attempt,
        lastError: msg,
      });
      return false;
    }
  }

  async refreshStats(): Promise<LavalinkStats | null> {
    try {
      const res = await fetch(`${this.baseUrl}/v4/stats`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return this.latestStats;
      const data = (await res.json()) as Partial<LavalinkStats>;
      if (data && data.memory && data.cpu) {
        this.latestStats = {
          players: Number(data.players ?? 0),
          playingPlayers: Number(data.playingPlayers ?? 0),
          uptime: Number(data.uptime ?? 0),
          memory: {
            free: Number(data.memory.free ?? 0),
            used: Number(data.memory.used ?? 0),
            allocated: Number(data.memory.allocated ?? 0),
            reservable: Number(data.memory.reservable ?? 0),
          },
          cpu: {
            cores: Number(data.cpu.cores ?? 1),
            systemLoad: Number(data.cpu.systemLoad ?? 0),
            lavalinkLoad: Number(data.cpu.lavalinkLoad ?? 0),
          },
        };
      }
      return this.latestStats;
    } catch {
      return this.latestStats;
    }
  }

  private async pollOnce(): Promise<void> {
    if (this.stopped) return;
    const ok = await this.checkHealth();
    if (this.stopped) return;
    const delayMs = ok
      ? 15_000
      : Math.min(5_000, 500 * Math.pow(1.6, Math.min(this.attempt, 6)));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollOnce();
    }, Math.round(delayMs));
    this.timer.unref();
  }

  async loadTracks(identifier: string): Promise<LavalinkLoadResult> {
    const url = `${this.baseUrl}/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`;
    const res = await fetch(url, {
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      throw new Error(`Lavalink /v4/loadtracks failed with HTTP ${res.status}`);
    }

    const payload = (await res.json()) as {
      loadType?: string;
      data?: unknown;
    };

    const loadType = (payload.loadType ?? 'empty').toLowerCase();

    if (loadType === 'track' && payload.data && typeof payload.data === 'object') {
      const track = mapRawLavalinkTrack(payload.data as LavalinkRawTrack);
      return { loadType: 'track', playlistName: null, tracks: [track] };
    }

    if (loadType === 'playlist' && payload.data && typeof payload.data === 'object') {
      const data = payload.data as {
        info?: { name?: string };
        tracks?: LavalinkRawTrack[];
      };
      const tracks = Array.isArray(data.tracks)
        ? data.tracks.map(mapRawLavalinkTrack)
        : [];
      return {
        loadType: 'playlist',
        playlistName: data.info?.name ?? null,
        tracks,
      };
    }

    if (loadType === 'search' && Array.isArray(payload.data)) {
      const tracks = (payload.data as LavalinkRawTrack[]).map(mapRawLavalinkTrack);
      return { loadType: 'search', playlistName: null, tracks };
    }

    if (loadType === 'error') {
      const errData = payload.data as { message?: string } | undefined;
      log.warn(`Lavalink load error for "${identifier}": ${errData?.message ?? 'Unknown error'}`);
      return {
        loadType: 'error',
        playlistName: null,
        tracks: [],
        errorMessage: errData?.message ?? 'Failed to load tracks from Lavalink',
      };
    }

    return { loadType: 'empty', playlistName: null, tracks: [] };
  }

  async search(query: string, source?: SearchSource): Promise<LavalinkLoadResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { loadType: 'empty', playlistName: null, tracks: [] };
    }
    const isUrl = /^https?:\/\//i.test(trimmed);
    const identifier = isUrl || source === 'url' ? trimmed : `${toSearchPrefix(source)}${trimmed}`;
    return this.loadTracks(identifier);
  }
}
