import type {
  AudioEngineStatus,
  DesktopPreferences,
  LibraryUpdatePayload,
  LogEntry,
  PlayerState,
  QueueState,
  RemoteCommandPayload,
  RemoteStatus,
  StateSnapshotPayload,
  ToastPayload,
} from '@kaijin-re-zero/shared';
import { apiClient, setApiTransport } from '@/lib/apiClient';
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
          console.warn('[SpotiMobai Mobile] Native runtime info unavailable, falling back to origin:', err);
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

// --- Custom background storage (mobile shim: WebView file picker + localStorage) ---

const BG_STORAGE_KEY = 're-zero-custom-background:v1';
const MAX_BG_BYTES = 15 * 1024 * 1024;
const MAX_BG_DIM = 2560;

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

function detectImageMagic(bytes: Uint8Array): { mime: string; ext: string } | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

function hashBackgroundName(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function pickImageFileFromDevice(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp,image/gif';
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

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('Could not read the image file.'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode the image file.'));
    img.src = dataUrl;
  });
}

async function importBackgroundOnDevice(): Promise<{
  ok: boolean;
  canceled?: boolean;
  error?: string;
  fileName?: string;
  dataUrl?: string;
  width?: number;
  height?: number;
}> {
  const file = await pickImageFileFromDevice();
  if (!file) return { ok: false, canceled: true };
  if (file.size === 0 || file.size > MAX_BG_BYTES) {
    return { ok: false, error: 'Image must be between 1 byte and 15 MB.' };
  }
  const headerBytes = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const magic = detectImageMagic(headerBytes);
  if (!magic) {
    return { ok: false, error: 'Unsupported or invalid image file (PNG, JPEG, WebP, or GIF required).' };
  }
  let dataUrl = await fileToDataUrl(file);
  let finalMime = magic.mime;
  let finalExt = magic.ext;
  let width = 0;
  let height = 0;
  const img = await loadImageElement(dataUrl);
  width = img.naturalWidth || img.width;
  height = img.naturalHeight || img.height;

  const needsResize = Math.max(width, height) > MAX_BG_DIM;
  const tooBigForStorage = dataUrl.length > 3_500_000;
  if (magic.ext !== 'gif' && (needsResize || tooBigForStorage)) {
    const maxDim = needsResize ? MAX_BG_DIM : Math.min(1920, Math.max(width, height) || 1920);
    const scale = Math.min(1, maxDim / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(img, 0, 0, targetW, targetH);
      if (magic.ext === 'png' && !tooBigForStorage) {
        dataUrl = canvas.toDataURL('image/png');
        finalMime = 'image/png';
        finalExt = 'png';
      } else {
        dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        finalMime = 'image/jpeg';
        finalExt = 'jpg';
      }
      width = targetW;
      height = targetH;
    }
  }

  if (dataUrl.length > 4_500_000) {
    return { ok: false, error: 'Image is too large to store on this device. Try a smaller image.' };
  }
  const fileName = `bg-${hashBackgroundName(dataUrl)}.${finalExt}`;
  try {
    window.localStorage.setItem(BG_STORAGE_KEY, JSON.stringify({ fileName, dataUrl }));
  } catch {
    return { ok: false, error: 'Not enough storage on this device for the background image.' };
  }
  return {
    ok: true,
    fileName,
    dataUrl,
    width,
    height,
  };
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
      readDataUrl: async (fileName) => {
        const stored = readStoredBackground();
        if (!stored || stored.fileName !== fileName) return null;
        return stored.dataUrl;
      },
      clear: async () => {
        try {
          window.localStorage.removeItem(BG_STORAGE_KEY);
        } catch {
          // ignore
        }
        return true;
      },
    },
    backend: {
      getStatus: async () => buildBackendStatus(),
      onStatusChange: noopUnsub,
      restart: async () => buildBackendStatus(),
      getLogs: async () =>
        getRecentLogs().map((entry) => `${entry.timestamp} [${entry.level}] ${entry.scope}: ${entry.message}`),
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
      // Mirror the real socket flow: client emits state:request on connect,
      // server answers with the current snapshot.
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
    // diagnostics:subscribe / unsubscribe are unnecessary in-process (events are always forwarded)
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
    headers: stream.headers,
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
  // Vite dev middleware endpoints (see vite.config.ts) for browser-based mobile testing.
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
export function installMobileRuntime(): void {
  if (installed) return;
  installed = true;

  document.documentElement.classList.add('rz-mobile');
  getMobileGlobals().__reZeroMobile = { engine: mobileEngine };

  // 1. window.reZero compatibility shim
  window.reZero = createReZeroShim();

  // 2. In-process API transport
  setApiTransport(async (req) => {
    return mobileEngine.request({
      method: req.method,
      endpoint: req.endpoint,
      query: req.query,
      body: req.body,
      signal: req.signal,
    });
  });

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
    // Browser dev mode: the Vite dev server doubles as the loopback proxy.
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
