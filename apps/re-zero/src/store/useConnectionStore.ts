import { create } from 'zustand';
import {
  DEFAULT_BRIDGE_URL,
  type BridgeSettings,
  type DesktopPreferences,
  type HealthStatus,
  type PatchSettingsRequest,
  type RemoteStatus,
} from '@kaijin-re-zero/shared';
import { apiClient } from '@/lib/apiClient';
import { localAudioEngine } from '@/lib/localAudioEngine';
import { socketClient } from '@/lib/socketClient';
import { useLibraryStore } from './useLibraryStore';
import { usePlayerStore } from './usePlayerStore';
import { useUiStore } from './useUiStore';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'unauthorized';

const LOCAL_PREFS_STORAGE_KEY = 're-zero-desktop-prefs';

export const DEFAULT_CUSTOM_BACKGROUND: DesktopPreferences['customBackground'] = {
  enabled: false,
  imageFileName: null,
  positionX: 50,
  positionY: 50,
  zoom: 100,
  blurPx: 0,
  dimPercent: 35,
  autoColorSync: true,
  accentOverride: null,
  surfaceOverride: null,
  textOverride: null,
  extractedPalette: null,
};

export const DEFAULT_PREFS: DesktopPreferences = {
  bridgeUrl: DEFAULT_BRIDGE_URL,
  bridgeToken: '',
  theme: 'glass-dark',
  windowOpacity: 88,
  blurIntensity: 20,
  dynamicTintEnabled: true,
  dynamicTintIntensity: 65,
  texturePreset: 'none',
  textureIntensity: 35,
  customBackground: DEFAULT_CUSTOM_BACKGROUND,
  performanceMode: false,
  minimizeToTray: true,
  startMinimized: false,
  keepBackendRunning: false,
  crossfadeEnabled: false,
  crossfadeDurationSec: 4,
  audioOutputDeviceId: 'default',
  loudnessNormalization: false,
  loudnessMode: 'normal',
  autoplayEnabled: true,
  doubleClickAction: 'play',
  startupPlaybackContext: 'resume',
  pauseOnDeviceChange: false,
  autoGamingMode: true,
  maxCacheSizeGb: 3,
  showCachedInLibrary: false,
  speedFx: {
    speed: 1.0,
    pitchSemitones: 0,
    linkSpeedToPitch: false,
    keepAcrossTracks: true,
    reverbEnabled: false,
  },
  globalMediaKeysEnabled: true,
  hotkeys: {
    playPause: 'MediaPlayPause',
    next: 'MediaNextTrack',
    previous: 'MediaPreviousTrack',
    stop: 'MediaStop',
    miniPlayer: 'CommandOrControl+Shift+M',
  },
};

function mergePrefs(raw?: Partial<DesktopPreferences> | null): DesktopPreferences {
  if (!raw) {
    return {
      ...DEFAULT_PREFS,
      hotkeys: { ...DEFAULT_PREFS.hotkeys },
      speedFx: { ...DEFAULT_PREFS.speedFx },
      customBackground: { ...DEFAULT_CUSTOM_BACKGROUND },
    };
  }
  return {
    ...DEFAULT_PREFS,
    ...raw,
    hotkeys: {
      ...DEFAULT_PREFS.hotkeys,
      ...(raw.hotkeys ?? {}),
    },
    speedFx: {
      ...DEFAULT_PREFS.speedFx,
      ...(raw.speedFx ?? {}),
    },
    customBackground: {
      ...DEFAULT_CUSTOM_BACKGROUND,
      ...(raw.customBackground ?? {}),
      extractedPalette: raw.customBackground?.extractedPalette
        ? { ...raw.customBackground.extractedPalette }
        : DEFAULT_CUSTOM_BACKGROUND.extractedPalette,
    },
  };
}

function syncLocalAudioFromPrefs(
  prefs: DesktopPreferences,
  options: { applyOutputDevice?: boolean; smoothVolumeRamp?: boolean } = {},
): void {
  localAudioEngine.setCrossfade(prefs.crossfadeEnabled, prefs.crossfadeDurationSec);
  localAudioEngine.setLoudnessConfig(prefs.loudnessNormalization, prefs.loudnessMode);
  if (options.smoothVolumeRamp !== undefined) {
    localAudioEngine.setSmoothRamp(options.smoothVolumeRamp);
  }
  if (options.applyOutputDevice) {
    void localAudioEngine.setOutputDevice(prefs.audioOutputDeviceId);
  }
}

async function loadDesktopPreferences(): Promise<DesktopPreferences> {
  if (window.reZero?.preferences) {
    try {
      const loaded = await window.reZero.preferences.get();
      return mergePrefs(loaded);
    } catch {
      // fall through to localStorage
    }
  }
  try {
    const raw = window.localStorage.getItem(LOCAL_PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DesktopPreferences>;
      return mergePrefs(parsed);
    }
  } catch {
    // ignore storage errors
  }
  return mergePrefs(null);
}

async function saveDesktopPreferences(
  patch: Partial<DesktopPreferences>,
  current: DesktopPreferences,
): Promise<DesktopPreferences> {
  if (window.reZero?.preferences) {
    try {
      const saved = await window.reZero.preferences.set(patch);
      return mergePrefs(saved);
    } catch {
      // fall through
    }
  }
  const merged = mergePrefs({ ...current, ...patch });
  try {
    window.localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // ignore storage errors
  }
  return merged;
}

interface ConnectionState {
  initialized: boolean;
  preferences: DesktopPreferences;
  status: ConnectionStatus;
  lastError: string | null;
  health: HealthStatus | null;
  bridgeSettings: BridgeSettings | null;
  remoteStatus: RemoteStatus | null;

  initialize: () => Promise<void>;
  connectBridge: (overrideUrl?: string, overrideToken?: string) => Promise<void>;
  disconnectBridge: () => void;
  checkHealth: () => Promise<HealthStatus | null>;

  updatePreferences: (patch: Partial<DesktopPreferences>) => Promise<DesktopPreferences>;
  updateBridgeSettings: (patch: PatchSettingsRequest) => Promise<BridgeSettings | null>;
  setRemoteStatus: (status: RemoteStatus | null) => void;
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  initialized: false,
  preferences: DEFAULT_PREFS,
  status: 'disconnected',
  lastError: null,
  health: null,
  bridgeSettings: null,
  remoteStatus: null,

  initialize: async () => {
    if (get().initialized) return;

    const prefs = await loadDesktopPreferences();
    useUiStore.getState().applyVisualPrefs({
      theme: prefs.theme,
      windowOpacity: prefs.windowOpacity,
      blurIntensity: prefs.blurIntensity,
      dynamicTintEnabled: prefs.dynamicTintEnabled,
      dynamicTintIntensity: prefs.dynamicTintIntensity,
      texturePreset: prefs.texturePreset,
      textureIntensity: prefs.textureIntensity,
      customBackground: prefs.customBackground,
      performanceMode: prefs.performanceMode,
    });
    if (prefs.customBackground.enabled && prefs.customBackground.imageFileName) {
      void window.reZero?.backgrounds
        ?.readDataUrl(prefs.customBackground.imageFileName)
        .then((dataUrl) => {
          useUiStore.getState().setCustomBackgroundDataUrl(dataUrl);
        })
        .catch(() => undefined);
    }
    usePlayerStore.getState().setAutoplay(prefs.autoplayEnabled);
    usePlayerStore.getState().hydrateSpeedFx(prefs.speedFx);
    syncLocalAudioFromPrefs(prefs, { applyOutputDevice: true });
    apiClient.configure(prefs.bridgeUrl, prefs.bridgeToken);
    set({ preferences: prefs, initialized: true });

    // Pause playback when audio output device changes if enabled
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', () => {
        if (!get().preferences.pauseOnDeviceChange) return;
        const ps = usePlayerStore.getState();
        if (ps.player.status === 'playing') {
          void ps.togglePlayback();
          useUiStore.getState().pushToast('info', 'Paused playback after audio device change');
        }
      });
    }

    if (window.reZero?.hotkeys?.register) {
      void window.reZero.hotkeys.register(prefs.hotkeys, prefs.globalMediaKeysEnabled);
    }

    await get().connectBridge(prefs.bridgeUrl, prefs.bridgeToken);
  },

  connectBridge: async (overrideUrl, overrideToken) => {
    const prefs = get().preferences;
    const bridgeUrl = (overrideUrl ?? prefs.bridgeUrl).trim() || DEFAULT_BRIDGE_URL;
    const bridgeToken = (overrideToken ?? prefs.bridgeToken).trim();

    apiClient.configure(bridgeUrl, bridgeToken);
    set({ status: 'connecting', lastError: null });
    usePlayerStore.getState().setBridgeConnected(false);

    try {
      const health = await apiClient.getHealth();
      set({ health });
      if (!health.authenticated && bridgeToken) {
        set({
          status: 'unauthorized',
          lastError: 'Bridge token rejected by local backend (401 Unauthorized)',
        });
      }
    } catch {
      // Socket reconnect loop will keep trying once backend comes online
    }

    socketClient.connect(bridgeUrl, bridgeToken, {
      onConnect: () => {
        set({ status: 'connected', lastError: null });
        usePlayerStore.getState().setBridgeConnected(true);
        void get().checkHealth();
        void usePlayerStore.getState().fetchEqPresets();
        void useLibraryStore.getState().fetchAll();
        if (get().preferences.startupPlaybackContext !== 'empty') {
          void usePlayerStore.getState().restoreSavedSession();
        }
      },
      onDisconnect: (reason) => {
        if (get().status !== 'unauthorized') {
          set({
            status: reason === 'io client disconnect' ? 'disconnected' : 'connecting',
          });
        }
        usePlayerStore.getState().setBridgeConnected(false);
      },
      onConnectError: (err) => {
        const isUnauthorized =
          err.message.toUpperCase().includes('UNAUTHORIZED') || err.message.includes('401');
        set({
          status: isUnauthorized ? 'unauthorized' : 'disconnected',
          lastError: isUnauthorized
            ? 'Invalid bridge token — update it in Settings'
            : err.message || 'Cannot connect to local audio bridge',
        });
        usePlayerStore.getState().setBridgeConnected(false);
      },
      onStateSnapshot: (payload) => {
        syncLocalAudioFromPrefs(get().preferences, {
          smoothVolumeRamp: payload.settings.smoothVolumeRamp ?? true,
        });
        set({
          bridgeSettings: payload.settings,
          status: 'connected',
          lastError: null,
        });
        usePlayerStore.getState().syncBackendFilters(payload.player.filters);
      },
      onPlayerUpdate: (player) => {
        usePlayerStore.getState().syncBackendFilters(player.filters);
      },
      onQueueUpdate: () => {
        // Queue is owned locally by the single player state machine
      },
      onLibraryUpdate: (payload) => {
        void useLibraryStore.getState().handleLibraryUpdate(payload.kind);
      },
      onSettingsUpdate: (settings) => {
        syncLocalAudioFromPrefs(get().preferences, {
          smoothVolumeRamp: settings.smoothVolumeRamp ?? true,
        });
        set({ bridgeSettings: settings });
      },
      onToastNotify: (toast) => {
        useUiStore.getState().pushToast(toast.level, toast.message);
      },
      onRemoteStatus: (remoteStatus) => {
        set({ remoteStatus });
      },
      onRemoteCommand: (command) => {
        void usePlayerStore.getState().handleRemoteCommand(command);
      },
    });
  },

  disconnectBridge: () => {
    socketClient.disconnect();
    set({ status: 'disconnected' });
    usePlayerStore.getState().setBridgeConnected(false);
  },

  checkHealth: async () => {
    try {
      const health = await apiClient.getHealth();
      set({ health });
      return health;
    } catch {
      set({ health: null });
      return null;
    }
  },

  updatePreferences: async (patch) => {
    const prev = get().preferences;
    const next = await saveDesktopPreferences(patch, prev);
    set({ preferences: next });

    useUiStore.getState().applyVisualPrefs({
      theme: next.theme,
      windowOpacity: next.windowOpacity,
      blurIntensity: next.blurIntensity,
      dynamicTintEnabled: next.dynamicTintEnabled,
      dynamicTintIntensity: next.dynamicTintIntensity,
      texturePreset: next.texturePreset,
      textureIntensity: next.textureIntensity,
      customBackground: next.customBackground,
      performanceMode: next.performanceMode,
    });

    if (patch.autoplayEnabled !== undefined && patch.autoplayEnabled !== prev.autoplayEnabled) {
      usePlayerStore.getState().setAutoplay(next.autoplayEnabled);
    }

    syncLocalAudioFromPrefs(next, {
      applyOutputDevice:
        patch.audioOutputDeviceId !== undefined &&
        patch.audioOutputDeviceId !== prev.audioOutputDeviceId,
    });

    const connectionChanged =
      (patch.bridgeUrl !== undefined && patch.bridgeUrl !== prev.bridgeUrl) ||
      (patch.bridgeToken !== undefined && patch.bridgeToken !== prev.bridgeToken);

    if (connectionChanged) {
      await get().connectBridge(next.bridgeUrl, next.bridgeToken);
    }

    return next;
  },

  updateBridgeSettings: async (patch) => {
    try {
      const updated = await apiClient.patchSettings(patch);
      localAudioEngine.setSmoothRamp(updated.smoothVolumeRamp ?? true);
      set({ bridgeSettings: updated });
      useUiStore.getState().pushToast('success', 'Settings saved');
      return updated;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Failed to update settings');
      return null;
    }
  },

  setRemoteStatus: (remoteStatus) => set({ remoteStatus }),
}));
