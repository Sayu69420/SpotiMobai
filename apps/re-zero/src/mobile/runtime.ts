import type {
  AudioEngineStatus,
  CustomBackgroundMediaKind,
  DesktopPreferences,
  LibraryUpdatePayload,
  LogEntry,
  PlayerState,
  QueueState,
  RemoteCommandPayload,
  RemoteStatus,
  StateSnapshotPayload,
  ToastPayload,
  Track,
} from '@kaijin-re-zero/shared';
import { apiClient, setApiCommandTransport } from '@/lib/apiClient';
import {
  setLocalSocketBridge,
  type LocalSocketBridge,
  type SocketHandlers,
} from '@/lib/socketClient';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useUiStore } from '@/store/useUiStore';
import type {
  AudioSourceRuntimeUrl,
  EngineStartupStatus,
  ReZeroElectronApi,
} from '@/types/electron';
import {
  mobileEngine,
  type AudioStreamProxyParams,
  type ProxyResolvedStream,
} from './engine';
import { getRecentLogs } from './logger';
import { isNativeCapacitor } from './mode';
import { setMobileFetchProxyBase } from './net';
import { ReZeroNative, type NativeStreamInfo } from './nativePlugin';
import { EngineError } from './repos';
import type { ProviderUrlResolution } from './types';

const PREFS_STORAGE_KEY = 're-zero-desktop-prefs';
const DEFAULT_MUSIC_DIR = '/storage/emulated/0/Music';
const SEARCH_HISTORY_STORAGE_KEY = 're-zero-mobile-search-history:v1';

interface ReZeroMobileGlobals {
  __reZeroResolveStream?: (requestId: string, paramsJson: string) => void;
  __reZeroNativeMediaAction?: (action: string, positionMs?: number) => void;
  __reZeroAndroidBack?: () => void;
  __reZeroMobile?: { engine: typeof mobileEngine };
}

let installed = false;
let runtimeInfo: AudioSourceRuntimeUrl | null = null;
let runtimeInfoPromise: Promise<AudioSourceRuntimeUrl> | null = null;
let devEventsSource: EventSource | null = null;

function getMobileGlobals(): ReZeroMobileGlobals {
  return window as unknown as ReZeroMobileGlobals;
}

function readStoredPrefs(): Partial<DesktopPreferences> {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Partial<DesktopPreferences>) : {};
  } catch {
    return {};
  }
}

function writeStoredPrefs(value: Partial<DesktopPreferences>): void {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(value));
  } catch {
    // ignore quota / private mode errors
  }
}

function toMediaKind(
  mediaType?: 'image' | 'video',
  mime?: string,
  fileName?: string,
  animated?: boolean,
): CustomBackgroundMediaKind {
  if (mediaType === 'video' || /\.(mp4|m4v|webm)$/i.test(fileName || '')) {
    return 'video';
  }
  if (
    animated ||
    (mime && mime.toLowerCase().includes('gif')) ||
    /\.gif$/i.test(fileName || '')
  ) {
    return 'gif';
  }
  return 'image';
}

function loadRuntimeInfo(): Promise<AudioSourceRuntimeUrl> {
  if (runtimeInfo) return Promise.resolve(runtimeInfo);
  if (!runtimeInfoPromise) {
    runtimeInfoPromise = (async () => {
      let info: AudioSourceRuntimeUrl;
      if (isNativeCapacitor()) {
        try {
          const native = await ReZeroNative.getRuntimeInfo();
          info = {
            bridgeUrl: native.baseUrl || `http://127.0.0.1:${native.port}`,
            bridgeToken: native.token || '',
            host: native.host || '127.0.0.1',
            port: typeof native.port === 'number' ? native.port : null,
          };
        } catch (err) {
          console.warn(
            '[SpotiMobai Mobile] Native runtime info unavailable, falling back to origin:',
            err,
          );
          info = {
            bridgeUrl: window.location.origin,
            bridgeToken: '',
            host: window.location.hostname || '127.0.0.1',
            port: window.location.port ? Number(window.location.port) : null,
          };
        }
      } else {
        info = {
          bridgeUrl: window.location.origin,
          bridgeToken: '',
          host: window.location.hostname || '127.0.0.1',
          port: window.location.port ? Number(window.location.port) : null,
        };
      }
      runtimeInfo = info;
      apiClient.configure(info.bridgeUrl, info.bridgeToken);
      setMobileFetchProxyBase(info.bridgeUrl);
      return info;
    })();
  }
  return runtimeInfoPromise;
}

function buildBackendStatus(): EngineStartupStatus {
  const audioEngine = mobileEngine.audioSourceService.getStatus();
  return {
    stage: 'ready',
    message: 'Mobile audio engine ready',
    progress: 100,
    bridgeUrl: runtimeInfo?.bridgeUrl,
    proxyPort: runtimeInfo?.port ?? null,
    audioEngine,
    checks: {
      dbReady: true,
      innertubeReady: true,
      ytDlpReady: false,
      proxyReady: true,
    },
  };
}

async function fetchImageAsDataUrl(url: string): Promise<string | null> {
  if (isNativeCapacitor()) {
    try {
      const res = await ReZeroNative.fetchImageDataUrl({ url });
      return res?.dataUrl ?? null;
    } catch {
      // fall through to fetch
    }
  }
  try {
    const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

// --- Live & Custom background storage (Rust native storage on Android, dev proxy in browser) ---

const BG_STORAGE_KEY = 're-zero-custom-background:v1';
const MAX_VIDEO_BG_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_BG_BYTES = 25 * 1024 * 1024;

interface StoredBackground {
  fileName: string;
  dataUrl: string;
}

function readStoredBackground(): StoredBackground | null {
  try {
    const raw = window.localStorage.getItem(BG_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredBackground>;
    if (typeof parsed.fileName === 'string' && typeof parsed.dataUrl === 'string') {
      return { fileName: parsed.fileName, dataUrl: parsed.dataUrl };
    }
    return null;
  } catch {
    return null;
  }
}

function pickMediaFileFromDevice(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'video/mp4,video/webm,image/gif,image/webp,image/png,image/jpeg';
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    document.body.appendChild(input);
    let settled = false;
    const finish = (file: File | null) => {
      if (settled) return;
      settled = true;
      window.setTimeout(() => input.remove(), 0);
      resolve(file);
    };
    input.addEventListener('change', () => {
      finish(input.files && input.files[0] ? input.files[0] : null);
    });
    input.addEventListener('cancel', () => finish(null));
    input.click();
  });
}

async function importBackgroundOnDevice(): Promise<{
  ok: boolean;
  canceled?: boolean;
  error?: string;
  fileName?: string;
  dataUrl?: string;
  mediaUrl?: string;
  mediaKind?: CustomBackgroundMediaKind;
  width?: number;
  height?: number;
}> {
  // Native Android: SAF picker -> detached POSIX FD -> Rust native storage & HTTP 206 server
  if (isNativeCapacitor()) {
    try {
      const info = await loadRuntimeInfo();
      const res = await ReZeroNative.pickLiveBackground();
      if (res.canceled) return { ok: false, canceled: true };
      if (!res.ok || !res.fileName) {
        return { ok: false, error: res.error || 'Failed to import live background.' };
      }
      const mediaUrl =
        res.url || `${info.bridgeUrl}/api/bg/live/${encodeURIComponent(res.fileName)}`;
      const mediaKind = toMediaKind(res.mediaType, res.mime, res.fileName, res.animated);
      return {
        ok: true,
        fileName: res.fileName,
        dataUrl: mediaUrl,
        mediaUrl,
        mediaKind,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to pick live background.',
      };
    }
  }

  // Browser dev mode: upload binary stream to mobileDevProxy (/api/bg/upload)
  const file = await pickMediaFileFromDevice();
  if (!file) return { ok: false, canceled: true };
  const isVideoHint = file.type.startsWith('video/') || /\.(mp4|m4v|webm)$/i.test(file.name);
  const maxBytes = isVideoHint ? MAX_VIDEO_BG_BYTES : MAX_IMAGE_BG_BYTES;
  if (file.size === 0 || file.size > maxBytes) {
    return {
      ok: false,
      error: isVideoHint
        ? 'Live video background must be under 100 MB.'
        : 'Image background must be under 25 MB.',
    };
  }

  try {
    const info = await loadRuntimeInfo();
    const res = await fetch(`${info.bridgeUrl}/api/bg/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
      },
      body: file,
    });
    const payload = (await res.json()) as {
      ok?: boolean;
      error?: { message?: string } | string;
      fileName?: string;
      mime?: string;
      mediaType?: 'image' | 'video';
      sizeBytes?: number;
      animated?: boolean;
      url?: string;
    };
    if (!res.ok || !payload.ok || !payload.fileName) {
      const msg =
        typeof payload.error === 'string'
          ? payload.error
          : payload.error?.message || 'Failed to upload live background.';
      return { ok: false, error: msg };
    }
    const mediaUrl = `${info.bridgeUrl}/api/bg/live/${encodeURIComponent(payload.fileName)}`;
    return {
      ok: true,
      fileName: payload.fileName,
      dataUrl: mediaUrl,
      mediaUrl,
      mediaKind: toMediaKind(payload.mediaType, payload.mime, payload.fileName, payload.animated),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to upload live background.',
    };
  }
}

async function readBackgroundMediaUrl(fileName: string): Promise<string | null> {
  try {
    const info = await loadRuntimeInfo();
    if (fileName) {
      const directUrl = `${info.bridgeUrl}/api/bg/live/${encodeURIComponent(fileName)}`;
      try {
        const head = await fetch(directUrl, { method: 'HEAD' });
        if (head.ok) return directUrl;
      } catch {
        // fall through to metadata lookup
      }
    }
    if (isNativeCapacitor()) {
      const meta = await ReZeroNative.getLiveBackground();
      if (meta.active && meta.fileName) {
        if (!fileName || meta.fileName === fileName) {
          return (
            meta.url || `${info.bridgeUrl}/api/bg/live/${encodeURIComponent(meta.fileName)}`
          );
        }
      }
    } else {
      const res = await fetch(`${info.bridgeUrl}/api/bg/meta`);
      if (res.ok) {
        const data = (await res.json()) as { active?: { fileName?: string } | null };
        if (data.active?.fileName && (!fileName || data.active.fileName === fileName)) {
          return `${info.bridgeUrl}/api/bg/live/${encodeURIComponent(data.active.fileName)}`;
        }
      }
    }
  } catch {
    // Fall through to legacy localStorage lookup
  }
  const stored = readStoredBackground();
  if (!stored || stored.fileName !== fileName) return null;
  return stored.dataUrl;
}

async function listBackgroundLibrary(): Promise<
  Array<{
    id: string;
    label: string;
    subtitle?: string;
    fileName: string;
    dataUrl: string;
    mediaKind: CustomBackgroundMediaKind;
    mimeType: string;
    sizeBytes?: number;
    animated?: boolean;
  }>
> {
  try {
    const info = await loadRuntimeInfo();
    const res = await fetch(`${info.bridgeUrl}/api/bg/live/library.json`, {
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const raw = (await res.json()) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(
            item &&
              typeof item === 'object' &&
              typeof (item as { fileName?: unknown }).fileName === 'string',
          ),
      )
      .map((item) => {
        const fileName = String(item.fileName);
        const mediaType: 'image' | 'video' =
          item.mediaType === 'video' || /\.(mp4|m4v|webm)$/i.test(fileName) ? 'video' : 'image';
        const mimeType =
          typeof item.mimeType === 'string'
            ? item.mimeType
            : mediaType === 'video'
              ? 'video/mp4'
              : 'image/png';
        const animated = typeof item.animated === 'boolean' ? item.animated : mediaType === 'video';
        return {
          id: typeof item.id === 'string' ? item.id : fileName,
          label: typeof item.label === 'string' ? item.label : fileName,
          subtitle: typeof item.subtitle === 'string' ? item.subtitle : undefined,
          fileName,
          dataUrl: `${info.bridgeUrl}/api/bg/live/${encodeURIComponent(fileName)}`,
          mediaKind: toMediaKind(mediaType, mimeType, fileName, animated),
          mimeType,
          sizeBytes: typeof item.sizeBytes === 'number' ? item.sizeBytes : undefined,
          animated,
        };
      });
  } catch {
    return [];
  }
}

async function getActiveBackgroundMeta(): Promise<{
  active: boolean;
  fileName?: string;
  dataUrl?: string;
  mediaKind?: CustomBackgroundMediaKind;
  mimeType?: string;
  animated?: boolean;
} | null> {
  try {
    const info = await loadRuntimeInfo();
    if (isNativeCapacitor()) {
      const meta = await ReZeroNative.getLiveBackground();
      if (meta.active && meta.fileName) {
        return {
          active: true,
          fileName: meta.fileName,
          dataUrl:
            meta.url || `${info.bridgeUrl}/api/bg/live/${encodeURIComponent(meta.fileName)}`,
          mediaKind: toMediaKind(meta.mediaType, meta.mime, meta.fileName, meta.animated),
          mimeType: meta.mime,
          animated: meta.animated,
        };
      }
      return { active: false };
    }
    const res = await fetch(`${info.bridgeUrl}/api/bg/meta`);
    if (res.ok) {
      const data = (await res.json()) as {
        active?: {
          fileName?: string;
          mime?: string;
          mediaType?: 'image' | 'video';
          animated?: boolean;
        } | null;
      };
      if (data.active?.fileName) {
        return {
          active: true,
          fileName: data.active.fileName,
          dataUrl: `${info.bridgeUrl}/api/bg/live/${encodeURIComponent(data.active.fileName)}`,
          mediaKind: toMediaKind(
            data.active.mediaType,
            data.active.mime,
            data.active.fileName,
            data.active.animated,
          ),
          mimeType: data.active.mime,
          animated: data.active.animated,
        };
      }
    }
  } catch {
    // ignore
  }
  return { active: false };
}

async function clearBackgroundOnDevice(): Promise<boolean> {
  try {
    window.localStorage.removeItem(BG_STORAGE_KEY);
  } catch {
    // ignore
  }
  try {
    if (isNativeCapacitor()) {
      await ReZeroNative.clearLiveBackground();
    } else {
      const info = await loadRuntimeInfo();
      await fetch(`${info.bridgeUrl}/api/bg/live`, { method: 'DELETE' });
    }
  } catch {
    // ignore
  }
  return true;
}

// --- Local search history helper for mobile ---

interface StoredSearchHistoryItem {
  id: number;
  query: string;
  source: string;
  searchedAt: string;
}

function readMobileSearchHistory(): StoredSearchHistoryItem[] {
  try {
    const raw = window.localStorage.getItem(SEARCH_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredSearchHistoryItem[]) : [];
  } catch {
    return [];
  }
}

function writeMobileSearchHistory(items: StoredSearchHistoryItem[]): void {
  try {
    window.localStorage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(items.slice(0, 50)));
  } catch {
    // ignore
  }
}

// --- v3.0.0 Tauri Command -> MobileEngine dispatcher ---

async function dispatchMobileTauriCommand(
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const req = (
    method: string,
    endpoint: string,
    opts?: {
      query?: Record<string, string | number | boolean | null | undefined>;
      body?: unknown;
    },
  ) =>
    mobileEngine.request({
      method,
      endpoint,
      query: opts?.query,
      body: opts?.body,
    });

  switch (cmd) {
    // Health & Settings
    case 'health_get':
      return req('GET', '/api/health');
    case 'settings_get':
      return req('GET', '/api/settings');
    case 'settings_patch':
      return req('PATCH', '/api/settings', { body: args.patch });

    // Player & DSP
    case 'player_get':
      return req('GET', '/api/player');
    case 'player_toggle':
      return req('POST', '/api/player/toggle', { body: {} });
    case 'player_pause':
      return req('POST', '/api/player/pause', { body: {} });
    case 'player_resume':
      return req('POST', '/api/player/resume', { body: {} });
    case 'player_replay':
      return req('POST', '/api/player/replay', { body: {} });
    case 'player_stop':
      return req('POST', '/api/player/stop', { body: {} });
    case 'player_previous':
      return req('POST', '/api/player/previous', { body: {} });
    case 'player_skip':
      return req('POST', '/api/player/skip', { body: args.payload ?? {} });
    case 'player_seek':
      return req('POST', '/api/player/seek', { body: args.payload ?? {} });
    case 'player_volume':
      return req('POST', '/api/player/volume', { body: args.payload ?? {} });
    case 'player_loop':
      return req('POST', '/api/player/loop', { body: args.payload ?? {} });
    case 'player_shuffle':
      return req('POST', '/api/player/shuffle', { body: {} });
    case 'player_autoplay':
      return req('POST', '/api/player/autoplay', { body: args.payload ?? {} });
    case 'player_eq':
      return req('POST', '/api/player/eq', { body: args.payload ?? {} });
    case 'player_eq_presets_get':
      return req('GET', '/api/player/eq/presets');
    case 'player_eq_presets_create':
      return req('POST', '/api/player/eq/presets', { body: args.payload ?? {} });
    case 'player_eq_presets_delete':
      return req('DELETE', `/api/player/eq/presets/${encodeURIComponent(String(args.name ?? ''))}`);
    case 'player_filter':
      return req('POST', '/api/player/filter', { body: args.payload ?? {} });
    case 'player_timescale':
      return req('POST', '/api/player/timescale', { body: args.payload ?? {} });

    // Queue
    case 'queue_get':
      return req('GET', '/api/queue');
    case 'queue_play':
      return req('POST', '/api/queue/play', { body: args.payload ?? {} });
    case 'queue_jump':
      return req('POST', '/api/queue/jump', { body: args.payload ?? {} });
    case 'queue_move':
      return req('POST', '/api/queue/move', { body: args.payload ?? {} });
    case 'queue_remove_item':
      return req(
        'DELETE',
        `/api/queue/item/${encodeURIComponent(String(args.queueItemId ?? ''))}`,
      );
    case 'queue_clear':
      return req('DELETE', '/api/queue');

    // Search & Local Files
    case 'search_tracks':
      return req('GET', '/api/search', {
        query: {
          q: String(args.query ?? ''),
          source: typeof args.source === 'string' ? args.source : undefined,
          limit: typeof args.limit === 'number' ? args.limit : 15,
        },
      });
    case 'search_instant':
      return req('GET', '/api/search/instant', {
        query: {
          q: String(args.query ?? ''),
          limit: typeof args.limit === 'number' ? args.limit : 12,
        },
      });
    case 'local_get_files':
      return req('GET', '/api/local/files', {
        query: { q: typeof args.q === 'string' ? args.q : undefined },
      });
    case 'local_rescan_files':
      return req('POST', '/api/local/rescan');

    // Audio Meta & Prefetch
    case 'audio_get_meta': {
      const track = (args.track ?? {}) as Partial<Track>;
      return req('GET', '/api/audio/meta', {
        query: {
          identifier: track.identifier,
          uri: track.uri ?? undefined,
          localPath: track.localPath ?? undefined,
          source: track.source,
          title: track.title,
          author: track.author,
          durationMs: track.durationMs,
          isrc: track.isrc ?? undefined,
        },
      });
    }
    case 'audio_prefetch':
      return req('POST', '/api/audio/prefetch', { body: { tracks: args.tracks ?? [] } });

    // History, Session, Stats
    case 'history_get':
      return req('GET', '/api/history', {
        query: {
          limit: typeof args.limit === 'number' ? args.limit : 30,
          unique: typeof args.unique === 'boolean' ? args.unique : true,
        },
      });
    case 'history_record':
      return req('POST', '/api/history', { body: args.payload ?? {} });
    case 'history_commit':
      return req('POST', '/api/history/commit', { body: args.payload ?? {} });
    case 'history_clear':
      return req('DELETE', '/api/history');
    case 'session_get':
      return req('GET', '/api/session');
    case 'session_save':
      return req('PUT', '/api/session', { body: args.session ?? {} });
    case 'stats_get':
      return req('GET', '/api/stats', {
        query: { topLimit: typeof args.topLimit === 'number' ? args.topLimit : 10 },
      });

    // Favorites
    case 'favorites_get':
      return req('GET', '/api/favorites');
    case 'favorites_toggle':
      return req('POST', '/api/favorites/toggle', { body: args.payload ?? {} });

    // Playlists
    case 'playlists_get':
      return req('GET', '/api/playlists');
    case 'playlists_create':
      return req('POST', '/api/playlists', { body: args.payload ?? {} });
    case 'playlists_get_by_id':
      return req('GET', `/api/playlists/${encodeURIComponent(String(args.id ?? ''))}`);
    case 'playlists_update':
      return req('PATCH', `/api/playlists/${encodeURIComponent(String(args.id ?? ''))}`, {
        body: args.payload ?? {},
      });
    case 'playlists_delete':
      return req('DELETE', `/api/playlists/${encodeURIComponent(String(args.id ?? ''))}`);
    case 'playlists_add_tracks':
      return req(
        'POST',
        `/api/playlists/${encodeURIComponent(String(args.id ?? ''))}/tracks`,
        { body: args.payload ?? {} },
      );
    case 'playlists_reorder_tracks':
      return req(
        'PATCH',
        `/api/playlists/${encodeURIComponent(String(args.id ?? ''))}/tracks/reorder`,
        { body: args.payload ?? {} },
      );
    case 'playlists_remove_track':
      return req(
        'DELETE',
        `/api/playlists/${encodeURIComponent(String(args.id ?? ''))}/tracks/${encodeURIComponent(String(args.entryId ?? ''))}`,
      );
    case 'playlists_play':
      return req(
        'POST',
        `/api/playlists/${encodeURIComponent(String(args.id ?? ''))}/play`,
        { body: args.payload ?? {} },
      );
    case 'playlists_import':
      return req('POST', '/api/playlists/import', { body: args.payload ?? {} });

    // Lyrics
    case 'lyrics_get':
      return req('GET', '/api/lyrics', {
        query: {
          title: typeof args.title === 'string' ? args.title : '',
          artist: typeof args.artist === 'string' ? args.artist : undefined,
          durationMs: typeof args.durationMs === 'number' ? args.durationMs : undefined,
        },
      });

    // Discovery & Artist
    case 'discovery_home':
      return req('GET', '/api/discovery/home');
    case 'discovery_daily_mix_refresh':
      return req('POST', '/api/discovery/daily-mix/refresh');
    case 'discovery_daily_mix_play':
      return req('POST', '/api/discovery/daily-mix/play', { body: {} });
    case 'discovery_related':
      return req('POST', '/api/discovery/related', { body: args.payload ?? {} });
    case 'discovery_dismiss':
      return req('POST', '/api/discovery/dismiss', {
        body: { trackIdentifier: args.trackIdentifier },
      });
    case 'artist_get_profile':
      return req(
        'GET',
        `/api/artists/${encodeURIComponent(String(args.artistName ?? ''))}`,
        {
          query: {
            refresh: args.refresh ? '1' : undefined,
            browseId: typeof args.browseId === 'string' ? args.browseId : undefined,
          },
        },
      );

    // Sources
    case 'sources_get_status':
      return req('GET', '/api/sources/status');
    case 'sources_check_ytdlp_update':
      return req('POST', '/api/sources/ytdlp/check');
    case 'sources_update_ytdlp':
      return req('POST', '/api/sources/ytdlp/update');
    case 'sources_get_spotify_status':
      return req('GET', '/api/sources/spotify');
    case 'sources_save_spotify_credentials':
      return req('POST', '/api/sources/spotify', { body: args.payload ?? {} });
    case 'sources_clear_spotify_credentials':
      return req('DELETE', '/api/sources/spotify');

    // Media Cache & Offline Downloads
    case 'cache_get_stats':
      return req('GET', '/api/cache/stats');
    case 'cache_get_tracks':
      return req('GET', '/api/cache/tracks');
    case 'cache_patch_config':
      return req('PATCH', '/api/cache/config', { body: args.payload ?? {} });
    case 'cache_clear':
      return req('DELETE', '/api/cache');
    case 'cache_download_track':
      return req('POST', '/api/offline/download', { body: { track: args.track } });
    case 'cache_delete_track':
      return req(
        'DELETE',
        `/api/offline/tracks/${encodeURIComponent(String(args.cacheKey ?? ''))}`,
      );
    case 'cache_clear_audio':
      return req('DELETE', '/api/offline/tracks');

    // Diagnostics & Remote
    case 'diagnostics_get':
      return req('GET', '/api/diagnostics');
    case 'diagnostics_client_event':
      return req('POST', '/api/diagnostics/client-event', { body: args.event ?? {} });
    case 'remote_get_status':
      return req('GET', '/api/remote/status');
    case 'remote_toggle':
      return req('POST', '/api/remote/toggle', { body: { enabled: args.enabled } });
    case 'remote_regenerate':
      return req('POST', '/api/remote/regenerate');

    // Search History (localStorage-backed on mobile)
    case 'search_history_get': {
      const limit = typeof args.limit === 'number' ? args.limit : 12;
      return { items: readMobileSearchHistory().slice(0, limit) };
    }
    case 'search_history_record': {
      const query = String(args.query ?? '').trim();
      const source = String(args.source ?? 'all');
      if (!query) return { item: null };
      const existing = readMobileSearchHistory().filter(
        (it) => it.query.toLowerCase() !== query.toLowerCase(),
      );
      const item: StoredSearchHistoryItem = {
        id: Date.now(),
        query,
        source,
        searchedAt: new Date().toISOString(),
      };
      writeMobileSearchHistory([item, ...existing]);
      return { item };
    }
    case 'search_history_clear': {
      const prev = readMobileSearchHistory().length;
      writeMobileSearchHistory([]);
      return { cleared: true, deletedCount: prev };
    }

    // Profiles (single default local profile on mobile)
    case 'profiles_list': {
      const defaultProfile = {
        id: 'default',
        name: 'SpotiMobai',
        avatarColor: '#6366f1',
        avatarImageDataUrl: null,
        createdAt: new Date(0).toISOString(),
        lastUsedAt: new Date().toISOString(),
        isDefault: true,
      };
      return { profiles: [defaultProfile], activeProfileId: 'default' };
    }

    default:
      throw new EngineError(404, 'UNSUPPORTED_MOBILE_CMD', `Unsupported mobile command: ${cmd}`);
  }
}

function createReZeroShim(): ReZeroElectronApi {
  const noopUnsub = () => () => undefined;

  const shim: ReZeroElectronApi = {
    windowControls: {
      minimize: async () => undefined,
      toggleMaximize: async () => false,
      close: async () => {
        if (isNativeCapacitor()) {
          await ReZeroNative.moveToBackground().catch(() => undefined);
        }
      },
      isMaximized: async () => false,
      onMaximizedChange: noopUnsub,
      setMiniMode: async (enabled) => enabled,
      isMiniMode: async () => false,
      onMiniModeChange: noopUnsub,
      onVisibilityChange: noopUnsub,
      onPowerStateChange: noopUnsub,
      onBeforeQuit: noopUnsub,
    },
    preferences: {
      get: async () => readStoredPrefs() as DesktopPreferences,
      set: async (patch) => {
        const next = { ...readStoredPrefs(), ...patch };
        writeStoredPrefs(next);
        return next as DesktopPreferences;
      },
    },
    theme: {
      setNative: async (theme) => {
        if (isNativeCapacitor()) {
          void ReZeroNative.setTheme({ theme }).catch(() => undefined);
        }
        return theme;
      },
    },
    backgrounds: {
      pickAndImport: () => importBackgroundOnDevice(),
      readDataUrl: (fileName) => readBackgroundMediaUrl(fileName),
      getActiveMeta: () => getActiveBackgroundMeta(),
      listLibrary: () => listBackgroundLibrary(),
      clear: () => clearBackgroundOnDevice(),
    },
    backend: {
      getStatus: async () => buildBackendStatus(),
      onStatusChange: noopUnsub,
      restart: async () => buildBackendStatus(),
      getLogs: async () =>
        getRecentLogs().map(
          (entry) => `${entry.timestamp} [${entry.level}] ${entry.scope}: ${entry.message}`,
        ),
    },
    audioSource: {
      getStatus: async (): Promise<AudioEngineStatus> => mobileEngine.audioSourceService.getStatus(),
      search: (query, source, limit) => mobileEngine.search(query, source, limit ?? 15),
      resolveUrl: async (url): Promise<ProviderUrlResolution> =>
        mobileEngine.audioSourceService.resolveUrl(url),
      checkYtDlpUpdate: () => mobileEngine.audioSourceService.checkYtDlpUpdate(),
      updateYtDlp: () => mobileEngine.audioSourceService.updateYtDlp(),
      getRuntimeUrl: () => loadRuntimeInfo(),
    },
    splash: {
      setExpanded: async () => undefined,
      abort: async () => undefined,
      openOffline: async () => undefined,
    },
    hotkeys: {
      register: async () => ({ ok: true, failed: [] }),
      onAction: noopUnsub,
    },
    pickMusicFolder: async () => {
      if (!isNativeCapacitor()) return null;
      try {
        const res = await ReZeroNative.pickMusicFolder();
        if (res?.cancelled) return null;
        return res?.musicDir ?? null;
      } catch {
        return null;
      }
    },
    getDefaultMusicDir: async () => DEFAULT_MUSIC_DIR,
    openExternal: async (url) => {
      try {
        if (isNativeCapacitor()) {
          await ReZeroNative.openExternal({ url });
          return true;
        }
        window.open(url, '_blank', 'noopener,noreferrer');
        return true;
      } catch {
        return false;
      }
    },
    openCacheFolder: async () => false,
    updateTrayState: () => undefined,
    onTrayAction: noopUnsub,
    fetchImageDataUrl: fetchImageAsDataUrl,
    isStressMode: false,
  };
  return shim;
}

// --- In-process socket bridge ---

class InProcessSocketBridge implements LocalSocketBridge {
  private handlers: SocketHandlers | null = null;
  private connected = false;
  private unsubs: Array<() => void> = [];
  private diagnosticsListeners = new Set<(entry: LogEntry) => void>();
  private remoteStatusListeners = new Set<(status: RemoteStatus) => void>();

  connect(_bridgeUrl: string, _token: string, handlers: SocketHandlers): void {
    this.disconnect();
    this.handlers = handlers;
    this.connected = true;

    this.unsubs.push(
      mobileEngine.on('settings:update', (payload) => {
        if (this.handlers !== handlers) return;
        handlers.onSettingsUpdate(payload);
      }),
      mobileEngine.on('library:update', (payload: LibraryUpdatePayload) => {
        if (this.handlers !== handlers) return;
        handlers.onLibraryUpdate(payload);
      }),
      mobileEngine.on('player:update', (payload: PlayerState) => {
        if (this.handlers !== handlers) return;
        handlers.onPlayerUpdate(payload);
      }),
      mobileEngine.on('queue:update', (payload: QueueState) => {
        if (this.handlers !== handlers) return;
        handlers.onQueueUpdate(payload);
      }),
      mobileEngine.on('toast:notify', (payload: ToastPayload) => {
        if (this.handlers !== handlers) return;
        handlers.onToastNotify(payload);
      }),
      mobileEngine.on('diagnostics:log', (entry: LogEntry) => {
        if (this.handlers !== handlers) return;
        handlers.onDiagnosticsLog?.(entry);
        for (const cb of this.diagnosticsListeners) cb(entry);
      }),
      mobileEngine.on('remote:status', (status: RemoteStatus) => {
        if (this.handlers !== handlers) return;
        handlers.onRemoteStatus?.(status);
        for (const cb of this.remoteStatusListeners) cb(status);
      }),
      mobileEngine.on('remote:command', (command: RemoteCommandPayload) => {
        if (this.handlers !== handlers) return;
        handlers.onRemoteCommand?.(command);
      }),
    );

    queueMicrotask(() => {
      if (!this.connected || this.handlers !== handlers) return;
      handlers.onConnect();
      const snapshot: StateSnapshotPayload = mobileEngine.getSnapshot();
      handlers.onStateSnapshot(snapshot);
    });
  }

  disconnect(): void {
    this.connected = false;
    this.handlers = null;
    for (const unsub of this.unsubs) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this.unsubs = [];
  }

  isConnected(): boolean {
    return this.connected;
  }

  emit(event: string, payload: unknown): boolean {
    if (!this.connected) return false;
    if (event === 'state:request') {
      const snapshot: StateSnapshotPayload = mobileEngine.getSnapshot();
      this.handlers?.onStateSnapshot(snapshot);
      return true;
    }
    if (event === 'player:sync') {
      const data = payload as { player?: PlayerState; queue?: QueueState } | undefined;
      if (data?.player && data?.queue) {
        mobileEngine.syncLocalState(data.player, data.queue);
      }
      return true;
    }
    return true;
  }

  subscribeDiagnostics(cb: (entry: LogEntry) => void): () => void {
    this.diagnosticsListeners.add(cb);
    return () => {
      this.diagnosticsListeners.delete(cb);
    };
  }

  onRemoteStatus(cb: (status: RemoteStatus) => void): () => void {
    this.remoteStatusListeners.add(cb);
    return () => {
      this.remoteStatusListeners.delete(cb);
    };
  }
}

// --- Stream resolution bridge (native evaluateJavascript callback / Vite dev SSE) ---

function toNativeStreamInfo(stream: ProxyResolvedStream): NativeStreamInfo {
  return {
    url: stream.url,
    userAgent: stream.userAgent,
    headers: stream.headers ?? {},
    contentType: stream.contentType,
    codec: stream.codec,
    bitrateKbps: stream.bitrateKbps,
    sampleRate: stream.sampleRate,
    itag: stream.itag,
    loudnessDb: stream.loudnessDb,
    contentLength: stream.contentLength,
    isHls: stream.isHls,
    sourceProvider: stream.sourceProvider,
    expiresAt: stream.expiresAt,
  };
}

function describeStreamError(err: unknown): { code: string; message: string } {
  if (err instanceof EngineError) return { code: err.code, message: err.message };
  if (err instanceof Error) return { code: 'AUDIO_STREAM_RESOLVE_FAILED', message: err.message };
  return { code: 'AUDIO_STREAM_RESOLVE_FAILED', message: 'Could not resolve direct audio stream.' };
}

function registerNativeStreamResolver(): void {
  const globals = getMobileGlobals();
  globals.__reZeroResolveStream = (requestId: string, paramsJson: string) => {
    let params: AudioStreamProxyParams = {};
    try {
      const parsed = JSON.parse(paramsJson || '{}') as unknown;
      if (parsed && typeof parsed === 'object') params = parsed as AudioStreamProxyParams;
    } catch {
      params = {};
    }
    void (async () => {
      try {
        const stream = await mobileEngine.resolveStreamForProxy(params);
        await ReZeroNative.resolveStreamResult({
          requestId,
          ok: true,
          stream: toNativeStreamInfo(stream),
        });
      } catch (err) {
        const { code, message } = describeStreamError(err);
        await ReZeroNative.resolveStreamResult({
          requestId,
          ok: false,
          errorCode: code,
          errorMessage: message,
        }).catch(() => undefined);
      }
    })();
  };
}

function registerDevStreamResolver(): void {
  if (typeof EventSource === 'undefined') return;
  const source = new EventSource('/__rezero_mobile/events');
  devEventsSource = source;
  source.addEventListener('resolve', (event) => {
    const raw = (event as MessageEvent<string>).data;
    let message: { requestId?: string; params?: AudioStreamProxyParams };
    try {
      message = JSON.parse(raw) as { requestId?: string; params?: AudioStreamProxyParams };
    } catch {
      return;
    }
    const requestId = message.requestId;
    if (!requestId) return;
    void (async () => {
      try {
        const stream = await mobileEngine.resolveStreamForProxy(message.params ?? {});
        await fetch('/__rezero_mobile/resolve-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId, ok: true, stream: toNativeStreamInfo(stream) }),
        });
      } catch (err) {
        const { code, message: errorMessage } = describeStreamError(err);
        await fetch('/__rezero_mobile/resolve-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId, ok: false, errorCode: code, errorMessage }),
        }).catch(() => undefined);
      }
    })();
  });
  source.onerror = () => {
    // EventSource reconnects automatically.
  };
}

// --- Native MediaSession / foreground notification sync ---

let mediaSyncStarted = false;

function startNativeMediaSync(): void {
  if (mediaSyncStarted || !isNativeCapacitor()) return;
  mediaSyncStarted = true;

  let lastKey = '';
  let lastPosition = -1;
  let lastSentAt = 0;

  const push = (force = false) => {
    const state = usePlayerStore.getState();
    const track = state.player.currentTrack;
    if (!track) {
      if (force || lastKey !== '__none__') {
        lastKey = '__none__';
        lastPosition = -1;
        lastSentAt = Date.now();
        void ReZeroNative.updateNowPlaying({
          title: '',
          artist: '',
          album: '',
          artworkUrl: null,
          playing: false,
          positionMs: 0,
          durationMs: 0,
          playbackRate: 1,
          hasTrack: false,
        }).catch(() => undefined);
      }
      return;
    }
    const playing = state.player.status === 'playing';
    const positionMs = Math.max(0, Math.round(state.player.positionMs || 0));
    const durationMs = Math.max(0, Math.round(state.player.durationMs || track.durationMs || 0));
    const playbackRate = state.speedFx.speed || 1;
    const key = JSON.stringify([
      track.identifier,
      track.title,
      track.author,
      track.artworkUrl ?? null,
      playing,
      state.player.status === 'buffering',
      durationMs,
      playbackRate,
    ]);
    const now = Date.now();
    const positionDrifted = lastPosition < 0 || Math.abs(positionMs - lastPosition) > 2500;
    if (!force && key === lastKey && (!positionDrifted || now - lastSentAt < 4000)) return;
    lastKey = key;
    lastPosition = positionMs;
    lastSentAt = now;
    void ReZeroNative.updateNowPlaying({
      title: track.title || 'Unknown title',
      artist: track.author || 'Unknown artist',
      album: 'SpotiMobai',
      artworkUrl: track.artworkUrl ?? null,
      playing,
      positionMs,
      durationMs,
      playbackRate,
      hasTrack: true,
    }).catch(() => undefined);
  };

  const globals = getMobileGlobals();
  globals.__reZeroNativeMediaAction = (action: string, positionMs?: number) => {
    const store = usePlayerStore.getState();
    switch (action) {
      case 'toggle':
      case 'play':
      case 'pause':
        void store.togglePlayback();
        break;
      case 'next':
        void store.skipTrack();
        break;
      case 'previous':
        void store.previousTrack();
        break;
      case 'stop':
        void store.stopPlayback();
        break;
      case 'seek':
        if (typeof positionMs === 'number' && Number.isFinite(positionMs)) {
          void store.seekTo(Math.max(0, positionMs));
        }
        break;
      default:
        break;
    }
    window.setTimeout(() => push(true), 120);
  };

  push(true);
  usePlayerStore.subscribe(() => push(false));
  window.setInterval(() => push(false), 5000);
}

/**
 * Synchronous installation of the mobile runtime (shim + in-process transports).
 * Safe to call once during boot before React renders. Heavy async work (engine init,
 * native runtime info) continues in the background.
 */
export function installMobileRuntime(opts?: { mobileUi?: boolean }): void {
  if (installed) return;
  installed = true;

  if (opts?.mobileUi !== false) {
    document.documentElement.classList.add('rz-mobile');
  }
  getMobileGlobals().__reZeroMobile = { engine: mobileEngine };

  // 1. window.reZero compatibility shim
  window.reZero = createReZeroShim();

  // 2. In-process v3.0.0 Tauri command transport
  setApiCommandTransport(dispatchMobileTauriCommand);

  // 3. In-process socket bridge
  setLocalSocketBridge(new InProcessSocketBridge());

  // 4. Stream resolving callbacks for the loopback proxy
  if (isNativeCapacitor()) {
    registerNativeStreamResolver();
  } else {
    registerDevStreamResolver();
  }

  // 5. Kick off runtime info + audio engine initialization (non-blocking)
  if (!isNativeCapacitor()) {
    setMobileFetchProxyBase(window.location.origin);
  }
  void loadRuntimeInfo().catch(() => undefined);
  if (isNativeCapacitor()) {
    void ReZeroNative.requestNotificationsPermission().catch(() => undefined);
  }
  void loadRuntimeInfo()
    .then(() => mobileEngine.init())
    .then((status) => {
      console.info('[SpotiMobai Mobile] Audio engine initialized:', status.state);
    })
    .catch((err) => {
      console.warn('[SpotiMobai Mobile] Audio engine init failed:', err);
    });

  // 6. Native foreground notification / MediaSession bridge
  startNativeMediaSync();

  // 7. Android hardware/gesture back button: close overlays, navigate back, or background the app.
  if (isNativeCapacitor()) {
    getMobileGlobals().__reZeroAndroidBack = () => {
      const ui = useUiStore.getState();
      if (ui.expandedNowPlayingOpen) {
        ui.setExpandedNowPlayingOpen(false);
        return;
      }
      if (ui.queueDrawerOpen) {
        ui.setQueueDrawerOpen(false);
        return;
      }
      if (ui.activePopover) {
        ui.setActivePopover(null);
        return;
      }
      if (ui.canGoBack()) {
        ui.goBack();
        return;
      }
      void ReZeroNative.moveToBackground().catch(() => undefined);
    };
  }
}

export function getDevEventsSource(): EventSource | null {
  return devEventsSource;
}
