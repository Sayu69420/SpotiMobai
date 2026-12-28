import { contextBridge, ipcRenderer } from 'electron';
import type {
  AudioEngineStatus,
  DesktopPreferences,
  HotkeysConfig,
  SearchFilterSource,
  SearchResult,
  ThemeMode,
  YtDlpCheckUpdateResponse,
  YtDlpUpdateResponse,
} from '@kaijin-re-zero/shared';
import type {
  AudioSourceRuntimeUrl,
  AudioSourceUrlResolution,
  EngineStartupStatus,
} from './engineHost';
import type { HotkeyAction, HotkeyRegisterResult } from './hotkeys';
import type { MiniPlayerCommand, MiniPlayerStateSnapshot } from './miniWindow';

type TrayAction = 'toggle' | 'next' | 'previous';

interface TrayStatePayload {
  connected: boolean;
  trackTitle?: string | null;
  playing?: boolean;
  isMini?: boolean;
}

const reZeroApi = {
  windowControls: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke('window:toggle-maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:is-maximized'),
    onMaximizedChange: (cb: (isMaximized: boolean) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, maximized: boolean) => {
        cb(Boolean(maximized));
      };
      ipcRenderer.on('window:maximized-changed', listener);
      return () => {
        ipcRenderer.removeListener('window:maximized-changed', listener);
      };
    },
    setMiniMode: (enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke('window:set-mini-mode', enabled),
    isMiniMode: (): Promise<boolean> => ipcRenderer.invoke('window:is-mini-mode'),
    onMiniModeChange: (cb: (isMini: boolean) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, isMini: boolean) => {
        cb(Boolean(isMini));
      };
      ipcRenderer.on('window:mini-mode-changed', listener);
      return () => {
        ipcRenderer.removeListener('window:mini-mode-changed', listener);
      };
    },
    onVisibilityChange: (cb: (visible: boolean) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, visible: boolean) => {
        cb(Boolean(visible));
      };
      ipcRenderer.on('window:visibility-changed', listener);
      return () => {
        ipcRenderer.removeListener('window:visibility-changed', listener);
      };
    },
    onPowerStateChange: (cb: (lowPower: boolean) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, lowPower: boolean) => {
        cb(Boolean(lowPower));
      };
      ipcRenderer.on('window:power-state-changed', listener);
      return () => {
        ipcRenderer.removeListener('window:power-state-changed', listener);
      };
    },
    getBatteryState: (): Promise<boolean> => ipcRenderer.invoke('power:get-battery-state'),
    onBatteryStateChange: (cb: (onBattery: boolean) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, onBattery: boolean) => {
        cb(Boolean(onBattery));
      };
      ipcRenderer.on('power:battery-state-changed', listener);
      return () => {
        ipcRenderer.removeListener('power:battery-state-changed', listener);
      };
    },
    onBeforeQuit: (cb: () => void): (() => void) => {
      const listener = () => cb();
      ipcRenderer.on('app:before-quit', listener);
      return () => {
        ipcRenderer.removeListener('app:before-quit', listener);
      };
    },
  },
  preferences: {
    get: (): Promise<DesktopPreferences> => ipcRenderer.invoke('preferences:get'),
    set: (patch: Partial<DesktopPreferences>): Promise<DesktopPreferences> =>
      ipcRenderer.invoke('preferences:set', patch),
  },
  theme: {
    setNative: (theme: ThemeMode): Promise<string> => ipcRenderer.invoke('theme:set-native', theme),
  },
  backgrounds: {
    pickAndImport: (): Promise<{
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
    }> => ipcRenderer.invoke('backgrounds:pick-and-import'),
    readDataUrl: (fileName: string): Promise<string | null> =>
      ipcRenderer.invoke('backgrounds:read-data-url', fileName),
    getActiveMeta: (): Promise<{
      active: boolean;
      fileName?: string;
      dataUrl?: string;
      mediaType?: 'image' | 'video';
      mimeType?: string;
      animated?: boolean;
    } | null> => ipcRenderer.invoke('backgrounds:get-active-meta'),
    listLibrary: (): Promise<
      Array<{
        id: string;
        label: string;
        subtitle?: string;
        fileName: string;
        dataUrl: string;
        mediaType: 'image' | 'video';
        mimeType: string;
        sizeBytes?: number;
        animated?: boolean;
      }>
    > => ipcRenderer.invoke('backgrounds:list-library'),
    clear: (): Promise<boolean> => ipcRenderer.invoke('backgrounds:clear'),
  },
  backend: {
    getStatus: (): Promise<EngineStartupStatus> => ipcRenderer.invoke('backend:get-status'),
    onStatusChange: (cb: (status: EngineStartupStatus) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, status: EngineStartupStatus) => {
        cb(status);
      };
      ipcRenderer.on('backend:status', listener);
      return () => {
        ipcRenderer.removeListener('backend:status', listener);
      };
    },
    restart: (): Promise<EngineStartupStatus> => ipcRenderer.invoke('backend:restart'),
    getLogs: (): Promise<string[]> => ipcRenderer.invoke('backend:get-logs'),
  },
  audioSource: {
    getStatus: (): Promise<AudioEngineStatus> => ipcRenderer.invoke('audio-source:get-status'),
    search: (
      query: string,
      source: SearchFilterSource = 'all',
      limit = 15,
    ): Promise<SearchResult> => ipcRenderer.invoke('audio-source:search', query, source, limit),
    resolveUrl: (url: string): Promise<AudioSourceUrlResolution> =>
      ipcRenderer.invoke('audio-source:resolve-url', url),
    checkYtDlpUpdate: (): Promise<YtDlpCheckUpdateResponse> =>
      ipcRenderer.invoke('audio-source:check-ytdlp-update'),
    updateYtDlp: (): Promise<YtDlpUpdateResponse> =>
      ipcRenderer.invoke('audio-source:update-ytdlp'),
    getRuntimeUrl: (): Promise<AudioSourceRuntimeUrl> =>
      ipcRenderer.invoke('audio-source:get-runtime-url'),
  },
  splash: {
    setExpanded: (expanded: boolean): Promise<void> =>
      ipcRenderer.invoke('splash:set-expanded', Boolean(expanded)),
    abort: (): Promise<void> => ipcRenderer.invoke('splash:abort'),
    openOffline: (): Promise<void> => ipcRenderer.invoke('splash:open-offline'),
  },
  miniPlayer: {
    pushState: (state: MiniPlayerStateSnapshot): void => {
      ipcRenderer.send('mini-player:state-update', state);
    },
    getState: (): Promise<MiniPlayerStateSnapshot | null> =>
      ipcRenderer.invoke('mini-player:get-state'),
    onStateUpdate: (cb: (state: MiniPlayerStateSnapshot) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: MiniPlayerStateSnapshot) => {
        cb(state);
      };
      ipcRenderer.on('mini-player:state', listener);
      return () => {
        ipcRenderer.removeListener('mini-player:state', listener);
      };
    },
    onRequestState: (cb: () => void): (() => void) => {
      const listener = () => cb();
      ipcRenderer.on('mini-player:request-state', listener);
      return () => {
        ipcRenderer.removeListener('mini-player:request-state', listener);
      };
    },
    sendCommand: (command: MiniPlayerCommand): Promise<void> =>
      ipcRenderer.invoke('mini-player:command', command),
    onCommand: (cb: (command: MiniPlayerCommand) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, command: MiniPlayerCommand) => {
        cb(command);
      };
      ipcRenderer.on('mini-player:command', listener);
      return () => {
        ipcRenderer.removeListener('mini-player:command', listener);
      };
    },
  },
  hotkeys: {
    register: (config: HotkeysConfig, enabled: boolean): Promise<HotkeyRegisterResult> =>
      ipcRenderer.invoke('hotkeys:register', config, enabled),
    onAction: (cb: (action: HotkeyAction) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, action: HotkeyAction) => {
        cb(action);
      };
      ipcRenderer.on('hotkey:action', listener);
      return () => {
        ipcRenderer.removeListener('hotkey:action', listener);
      };
    },
  },
  pickMusicFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:pick-music-folder'),
  getDefaultMusicDir: (): Promise<string> => ipcRenderer.invoke('system:get-default-music-dir'),
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke('shell:open-external', url),
  openCacheFolder: (): Promise<boolean> => ipcRenderer.invoke('shell:open-cache-folder'),
  updateTrayState: (state: TrayStatePayload): void => {
    ipcRenderer.send('tray:update-state', state);
  },
  onTrayAction: (cb: (action: TrayAction) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, action: TrayAction) => {
      cb(action);
    };
    ipcRenderer.on('tray:action', listener);
    return () => {
      ipcRenderer.removeListener('tray:action', listener);
    };
  },
  fetchImageDataUrl: (url: string): Promise<string | null> =>
    ipcRenderer.invoke('image:fetch-data-url', url),
  isStressMode: process.env.SPOTIBAI_STRESS_MODE === '1',
};

contextBridge.exposeInMainWorld('reZero', reZeroApi);
