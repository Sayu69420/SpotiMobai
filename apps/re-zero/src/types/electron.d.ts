import type { DesktopPreferences, HotkeysConfig, ThemeMode } from '@kaijin-re-zero/shared';

export type TrayAction = 'toggle' | 'next' | 'previous';

export interface TrayStatePayload {
  connected: boolean;
  trackTitle?: string | null;
  playing?: boolean;
  isMini?: boolean;
}

export type BackendStartupStage =
  | 'starting-lavalink'
  | 'connecting'
  | 'verifying'
  | 'connected'
  | 'retrying'
  | 'failed';

export type BackendErrorCode =
  | 'JRE_MISSING'
  | 'JAR_MISSING'
  | 'PORT_IN_USE'
  | 'TIMEOUT'
  | 'SPAWN_ERROR'
  | null;

export interface BackendStartupStatus {
  stage: BackendStartupStage;
  message: string;
  attempt?: number;
  maxAttempts?: number;
  reason?: string | null;
  code?: BackendErrorCode;
  lavalinkPort?: number;
  lavalinkVersion?: string | null;
  sourceManagersCount?: number;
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

export interface ReZeroElectronApi {
  windowControls: {
    minimize: () => Promise<void>;
    toggleMaximize: () => Promise<boolean>;
    close: () => Promise<void>;
    isMaximized: () => Promise<boolean>;
    onMaximizedChange: (cb: (isMaximized: boolean) => void) => () => void;
    setMiniMode: (enabled: boolean) => Promise<boolean>;
    isMiniMode: () => Promise<boolean>;
    onMiniModeChange: (cb: (isMini: boolean) => void) => () => void;
    onVisibilityChange: (cb: (visible: boolean) => void) => () => void;
    onPowerStateChange?: (cb: (lowPower: boolean) => void) => () => void;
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
      width?: number;
      height?: number;
    }>;
    readDataUrl: (fileName: string) => Promise<string | null>;
    clear: () => Promise<boolean>;
  };
  backend: {
    getStatus: () => Promise<BackendStartupStatus>;
    onStatusChange: (cb: (status: BackendStartupStatus) => void) => () => void;
    restart: () => Promise<BackendStartupStatus>;
    getLogs?: () => Promise<string[]>;
  };
  splash?: {
    setExpanded: (expanded: boolean) => Promise<void>;
    abort: () => Promise<void>;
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
