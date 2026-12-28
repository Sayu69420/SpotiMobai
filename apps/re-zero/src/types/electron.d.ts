import type {
  AudioEngineStatus,
  DesktopPreferences,
  HotkeysConfig,
  SearchFilterSource,
  SearchResult,
  SearchSource,
  ThemeMode,
  Track,
  YtDlpCheckUpdateResponse,
  YtDlpUpdateResponse,
} from '@kaijin-re-zero/shared';

export type TrayAction = 'toggle' | 'next' | 'previous';

export interface TrayStatePayload {
  connected: boolean;
  trackTitle?: string | null;
  playing?: boolean;
  isMini?: boolean;
}

export type EngineStartupStage =
  | 'initializing-engine'
  | 'loading-library'
  | 'restoring-session'
  | 'ready'
  | 'offline'
  | 'failed';

export type EngineStartupErrorCode =
  | 'DB_ERROR'
  | 'PORT_BIND_ERROR'
  | 'OFFLINE'
  | 'YTDLP_MISSING'
  | 'ENGINE_INIT_ERROR'
  | null;

export interface EngineStartupChecks {
  dbReady: boolean;
  innertubeReady: boolean;
  ytDlpReady: boolean;
  proxyReady: boolean;
}

export interface EngineStartupStatus {
  stage: EngineStartupStage;
  message: string;
  progress: number;
  reason?: string | null;
  code?: EngineStartupErrorCode;
  bridgeUrl?: string;
  proxyPort?: number | null;
  startupMs?: number;
  checks?: EngineStartupChecks;
  audioEngine?: AudioEngineStatus | null;
}

export type BackendStartupStage = EngineStartupStage;
export type BackendErrorCode = EngineStartupErrorCode;
export type BackendStartupStatus = EngineStartupStatus;

export interface AudioSourceRuntimeUrl {
  bridgeUrl: string;
  bridgeToken: string;
  host: string;
  port: number | null;
}

export interface AudioSourceUrlResolution {
  source: SearchSource;
  loadType: 'track' | 'playlist' | 'empty';
  playlistName: string | null;
  tracks: Track[];
}

export interface MiniPlayerTrackSnapshot {
  identifier: string;
  title: string;
  author: string;
  artworkUrl: string | null;
  durationMs: number;
  isStream: boolean;
  uri?: string | null;
}

export interface MiniPlayerStateSnapshot {
  track: MiniPlayerTrackSnapshot | null;
  playing: boolean;
  paused: boolean;
  buffering: boolean;
  status: string;
  positionMs: number;
  durationMs: number;
  volume: number;
  playbackRate: number;
  updatedAt: number;
  theme: ThemeMode;
  performanceMode: boolean;
  accentLightEdge: string;
  accentDarkEdge: string;
  bridgeUrl: string;
  bridgeToken: string;
}

export type MiniPlayerCommand =
  | { type: 'toggle' }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'set-volume'; volume: number }
  | { type: 'expand' };

export type HotkeyAction = 'toggle' | 'next' | 'previous' | 'stop' | 'toggle-mini';

export interface HotkeyRegisterResult {
  ok: boolean;
  failed: string[];
}

export interface LiveBgLibraryItem {
  id: string;
  label: string;
  subtitle?: string;
  fileName: string;
  dataUrl: string;
  mediaType: 'image' | 'video';
  mimeType: string;
  sizeBytes?: number;
  animated?: boolean;
}

export interface ReZeroElectronApi {
  windowControls: {
    minimize: () => Promise<void>;
    toggleMaximize: () => Promise<boolean>;
    close: () => Promise<void>;
    isMaximized: () => Promise<boolean>;
    startDragging?: () => Promise<void>;
    onMaximizedChange: (cb: (isMaximized: boolean) => void) => () => void;
    setMiniMode: (enabled: boolean) => Promise<boolean>;
    isMiniMode: () => Promise<boolean>;
    onMiniModeChange: (cb: (isMini: boolean) => void) => () => void;
    onVisibilityChange: (cb: (visible: boolean) => void) => () => void;
    onPowerStateChange?: (cb: (lowPower: boolean) => void) => () => void;
    getBatteryState?: () => Promise<boolean>;
    onBatteryStateChange?: (cb: (onBattery: boolean) => void) => () => void;
    onBeforeQuit?: (cb: () => void) => () => void;
  };
  preferences: {
    get: () => Promise<DesktopPreferences>;
    set: (patch: Partial<DesktopPreferences>) => Promise<DesktopPreferences>;
  };
  theme?: {
    setNative: (theme: ThemeMode) => Promise<string>;
  };
  backgrounds?: {
    pickAndImport: () => Promise<{
      ok: boolean;
      canceled?: boolean;
      error?: string;
      fileName?: string;
      dataUrl?: string;
      mediaType?: 'image' | 'video';
      mimeType?: string;
      sizeBytes?: number;
      animated?: boolean;
      width?: number;
      height?: number;
    }>;
    readDataUrl: (fileName: string) => Promise<string | null>;
    getActiveMeta?: () => Promise<{
      active: boolean;
      fileName?: string;
      dataUrl?: string;
      mediaType?: 'image' | 'video';
      mimeType?: string;
      animated?: boolean;
    } | null>;
    listLibrary?: () => Promise<LiveBgLibraryItem[]>;
    clear: () => Promise<boolean>;
  };
  backend: {
    getStatus: () => Promise<EngineStartupStatus>;
    onStatusChange: (cb: (status: EngineStartupStatus) => void) => () => void;
    restart: () => Promise<EngineStartupStatus>;
    getLogs: () => Promise<string[]>;
  };
  audioSource: {
    getStatus: () => Promise<AudioEngineStatus>;
    search: (
      query: string,
      source?: SearchFilterSource,
      limit?: number,
    ) => Promise<SearchResult>;
    resolveUrl: (url: string) => Promise<AudioSourceUrlResolution>;
    checkYtDlpUpdate: () => Promise<YtDlpCheckUpdateResponse>;
    updateYtDlp: () => Promise<YtDlpUpdateResponse>;
    getRuntimeUrl: () => Promise<AudioSourceRuntimeUrl>;
  };
  splash: {
    setExpanded: (expanded: boolean) => Promise<void>;
    abort: () => Promise<void>;
    openOffline: () => Promise<void>;
  };
  miniPlayer?: {
    pushState: (state: MiniPlayerStateSnapshot) => void;
    getState: () => Promise<MiniPlayerStateSnapshot | null>;
    onStateUpdate: (cb: (state: MiniPlayerStateSnapshot) => void) => () => void;
    onRequestState: (cb: () => void) => () => void;
    sendCommand: (command: MiniPlayerCommand) => Promise<void>;
    onCommand: (cb: (command: MiniPlayerCommand) => void) => () => void;
  };
  hotkeys: {
    register: (config: HotkeysConfig, enabled: boolean) => Promise<HotkeyRegisterResult>;
    onAction: (cb: (action: HotkeyAction) => void) => () => void;
  };
  pickMusicFolder: () => Promise<string | null>;
  getDefaultMusicDir: () => Promise<string>;
  openExternal: (url: string) => Promise<boolean>;
  openCacheFolder?: () => Promise<boolean>;
  updateTrayState: (state: TrayStatePayload) => void;
  onTrayAction: (cb: (action: TrayAction) => void) => () => void;
  fetchImageDataUrl: (url: string) => Promise<string | null>;
  isStressMode?: boolean;
}

declare global {
  interface Window {
    reZero?: ReZeroElectronApi;
  }
}
