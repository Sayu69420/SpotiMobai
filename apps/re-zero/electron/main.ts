import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, nativeImage, nativeTheme, powerMonitor, session, shell } from 'electron';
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
import {
  EngineHost,
  type AudioSourceRuntimeUrl,
  type AudioSourceUrlResolution,
  type EngineStartupStatus,
} from './engineHost';
import { HotkeyManager, type HotkeyAction } from './hotkeys';
import {
  closeMiniWindowSilently,
  createMiniWindow,
  type MiniPlayerCommand,
  type MiniPlayerStateSnapshot,
} from './miniWindow';
import { resolveAppPaths } from './paths';
import {
  closeSplashWindowSilently,
  createSplashWindow,
  setSplashExpanded,
} from './splashWindow';
import { PreferencesStore } from './store';
import { TrayController, type TrayMediaAction, type TrayState } from './tray';

// Central Portable / Installer path initialization — MUST run before requestSingleInstanceLock()
const portableRootDir =
  process.env.PORTABLE_EXECUTABLE_DIR?.trim() || process.env.SPOTIBAI_PORTABLE_DIR?.trim() || null;
const appPaths = resolveAppPaths({
  portableDir: portableRootDir,
  defaultUserDataDir: app.getPath('userData'),
});
if (appPaths.isPortable) {
  fs.mkdirSync(appPaths.dataDir, { recursive: true });
  fs.mkdirSync(appPaths.sessionDataDir, { recursive: true });
  app.setPath('userData', appPaths.dataDir);
  app.setPath('sessionData', appPaths.sessionDataDir);
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB safety cap
const MAX_CUSTOM_BG_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB image/GIF safety cap
const MAX_CUSTOM_BG_VIDEO_BYTES = 150 * 1024 * 1024; // 150 MB live video safety cap
const MAX_CUSTOM_BG_DIM = 2560; // Downscale larger static images to <= 2560px
const ARTWORK_CACHE_MAX_FILES = 400;
const ARTWORK_CACHE_MAX_BYTES = 80 * 1024 * 1024; // 80 MB

let artworkPruneInFlight = false;

function getMediaCacheDir(): string {
  return appPaths.mediaCacheDir;
}

function getArtworkCacheDir(): string {
  return appPaths.artworkCacheDir;
}

function getBackgroundsDir(): string {
  return appPaths.backgroundsDir;
}

interface DetectedBgMedia {
  mime: string;
  ext: string;
  mediaType: 'image' | 'video';
  animated: boolean;
}

function detectBgMediaMagic(buf: Buffer): DetectedBgMedia | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: 'png', mediaType: 'image', animated: false };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg', mediaType: 'image', animated: false };
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      buf.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return { mime: 'image/gif', ext: 'gif', mediaType: 'image', animated: true };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const animated = buf.includes(Buffer.from('ANIM'));
    return { mime: 'image/webp', ext: 'webp', mediaType: 'image', animated };
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { mime: 'video/mp4', ext: 'mp4', mediaType: 'video', animated: true };
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mime: 'video/webm', ext: 'webm', mediaType: 'video', animated: true };
  }
  return null;
}

async function readHeaderBytes(filePath: string, maxLen = 4096): Promise<Buffer> {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxLen);
    const { bytesRead } = await fh.read(buf, 0, maxLen, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function sha1File(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function buildDesktopBgUrl(fileName: string): string | null {
  const runtime = engineHost?.getRuntimeUrl();
  if (!runtime?.bridgeUrl) return null;
  const base = runtime.bridgeUrl.replace(/\/+$/, '');
  const tokenQuery = runtime.bridgeToken ? `?token=${encodeURIComponent(runtime.bridgeToken)}` : '';
  return `${base}/api/bg/live/${encodeURIComponent(fileName)}${tokenQuery}`;
}

function isLocalOrigin(rawOrigin: string | undefined | null): boolean {
  if (!rawOrigin) return false;
  if (rawOrigin === 'file://' || rawOrigin.startsWith('file://')) return true;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === 'file:') return true;
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function pruneArtworkCache(cacheDir: string): Promise<void> {
  if (artworkPruneInFlight) return;
  artworkPruneInFlight = true;
  try {
    const names = await fs.promises.readdir(cacheDir);
    const entries: Array<{ hash: string; binPath: string; metaPath: string; mtimeMs: number; size: number }> = [];
    let totalBytes = 0;

    for (const name of names) {
      if (!name.endsWith('.bin')) continue;
      const hash = name.slice(0, -4);
      const binPath = path.join(cacheDir, name);
      const metaPath = path.join(cacheDir, `${hash}.json`);
      try {
        const binStat = await fs.promises.stat(binPath);
        let size = binStat.size;
        try {
          const metaStat = await fs.promises.stat(metaPath);
          size += metaStat.size;
        } catch {
          // Meta file may be missing
        }
        totalBytes += size;
        entries.push({ hash, binPath, metaPath, mtimeMs: binStat.mtimeMs, size });
      } catch {
        // Ignore vanished files
      }
    }

    if (entries.length <= ARTWORK_CACHE_MAX_FILES && totalBytes <= ARTWORK_CACHE_MAX_BYTES) {
      return;
    }

    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remaining = entries.length;
    for (const entry of entries) {
      if (remaining <= ARTWORK_CACHE_MAX_FILES && totalBytes <= ARTWORK_CACHE_MAX_BYTES) {
        break;
      }
      await fs.promises.unlink(entry.binPath).catch(() => {});
      await fs.promises.unlink(entry.metaPath).catch(() => {});
      remaining -= 1;
      totalBytes -= entry.size;
    }
  } catch {
    // Ignore cache prune errors
  } finally {
    artworkPruneInFlight = false;
  }
}

const NORMAL_MIN_WIDTH = 1000;
const NORMAL_MIN_HEIGHT = 660;
const SPLASH_MIN_DISPLAY_MS = 450;
const QUIT_SHUTDOWN_TIMEOUT_MS = 2500;
const isStressMode = process.env.SPOTIBAI_STRESS_MODE === '1';

let mainWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let miniWindow: BrowserWindow | null = null;
let prefsStore: PreferencesStore | null = null;
let trayController: TrayController | null = null;
let engineHost: EngineHost | null = null;
let hotkeyManager: HotkeyManager | null = null;
let isQuitting = false;
let quitShutdownStarted = false;
let quitShutdownCompleted = false;

let mainWindowReadyToShow = false;
let engineReadyGatePassed = isStressMode;
let allowOfflineReveal = false;
let startupRevealed = isStressMode;
let suppressAutoReveal = false;
let splashShownAt: number | null = null;
let splashFloorTimer: ReturnType<typeof setTimeout> | null = null;
let revealFadeTimer: ReturnType<typeof setInterval> | null = null;

let isMiniMode = false;
let latestMiniPlayerState: MiniPlayerStateSnapshot | null = null;

function resolveAppIconPath(): string | undefined {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(__dirname, '../resources/icon.ico'),
          path.join(__dirname, '../resources/spotibai-logo.png'),
          path.join(__dirname, '../resources/icon.png'),
        ]
      : [
          path.join(__dirname, '../resources/spotibai-logo.png'),
          path.join(__dirname, '../resources/icon.png'),
          path.join(__dirname, '../resources/icon.ico'),
        ];
  return candidates.find((p) => fs.existsSync(p));
}

function syncNativeTheme(theme: ThemeMode): void {
  const isDark = theme === 'dark' || theme === 'glass-dark';
  nativeTheme.themeSource = isDark ? 'dark' : 'light';
}

function applyWindowMaterial(win: BrowserWindow, prefs: DesktopPreferences): void {
  if (win.isDestroyed()) return;
  const isDark = prefs.theme === 'dark' || prefs.theme === 'glass-dark';
  const useGlass =
    (prefs.theme === 'glass-light' || prefs.theme === 'glass-dark') && !prefs.performanceMode;

  syncNativeTheme(prefs.theme);

  if (process.platform === 'win32') {
    try {
      win.setBackgroundColor(useGlass ? '#00000000' : isDark ? '#101012' : '#EAEAEA');
      win.setBackgroundMaterial(useGlass ? 'acrylic' : 'none');
    } catch {
      // Clean translucent fallback on Windows 10 where setBackgroundMaterial may throw
    }
  } else if (process.platform === 'darwin') {
    try {
      win.setVibrancy(useGlass ? 'under-window' : null);
    } catch {
      // Ignore unsupported vibrancy
    }
  }
}

function clearRevealFadeTimer(): void {
  if (revealFadeTimer) {
    clearInterval(revealFadeTimer);
    revealFadeTimer = null;
  }
}

function clearSplashFloorTimer(): void {
  if (splashFloorTimer) {
    clearTimeout(splashFloorTimer);
    splashFloorTimer = null;
  }
}

function ensureSplashWindow(): BrowserWindow {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.show();
    splashWindow.focus();
    if (splashShownAt === null) {
      splashShownAt = Date.now();
    }
    return splashWindow;
  }

  const win = createSplashWindow({
    iconPath: resolveAppIconPath(),
    theme: prefsStore?.get().theme,
    shouldShowOnReady: () => !startupRevealed && !isQuitting,
    onShown: () => {
      if (splashShownAt === null) {
        splashShownAt = Date.now();
      }
    },
    onUserAbort: () => {
      if (!isQuitting) {
        isQuitting = true;
        clearRevealFadeTimer();
        clearSplashFloorTimer();
        app.quit();
      }
    },
    onClosed: () => {
      if (splashWindow === win) {
        splashWindow = null;
      }
    },
  });

  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed() && engineHost) {
      win.webContents.send('backend:status', engineHost.getStatus());
    }
  });

  splashWindow = win;
  return win;
}

function revealMainWindowAfterStartup(): void {
  if (startupRevealed || isQuitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;

  startupRevealed = true;
  clearRevealFadeTimer();

  const win = mainWindow;
  if (isStressMode) {
    closeSplashWindowSilently(splashWindow);
    splashWindow = null;
    win.show();
    win.focus();
    return;
  }

  let canFade = false;
  try {
    win.setOpacity(0);
    canFade = true;
  } catch {
    canFade = false;
  }

  win.show();
  win.focus();

  if (!canFade) {
    closeSplashWindowSilently(splashWindow);
    splashWindow = null;
    return;
  }

  let step = 0;
  const totalSteps = 9;
  revealFadeTimer = setInterval(() => {
    step += 1;
    if (win.isDestroyed()) {
      clearRevealFadeTimer();
      closeSplashWindowSilently(splashWindow);
      splashWindow = null;
      return;
    }

    const progress = Math.min(1, step / totalSteps);
    // Ease-out quadratic fade for crisp reveal
    const eased = 1 - (1 - progress) * (1 - progress);
    try {
      win.setOpacity(eased);
    } catch {
      // Ignore platform opacity quirk
    }

    if (step === 2 && splashWindow) {
      closeSplashWindowSilently(splashWindow);
      splashWindow = null;
    }

    if (step >= totalSteps) {
      clearRevealFadeTimer();
      try {
        win.setOpacity(1);
      } catch {
        // Ignore
      }
      if (splashWindow) {
        closeSplashWindowSilently(splashWindow);
        splashWindow = null;
      }
    }
  }, 18);
}

function tryCompleteStartupGate(bypassFloor = false): void {
  if (startupRevealed || isQuitting) return;
  const canRevealEngine = engineReadyGatePassed || allowOfflineReveal;
  if (!mainWindowReadyToShow || !canRevealEngine) return;

  if (suppressAutoReveal && !allowOfflineReveal) {
    startupRevealed = true;
    clearSplashFloorTimer();
    closeSplashWindowSilently(splashWindow);
    splashWindow = null;
    return;
  }

  if (!bypassFloor && !allowOfflineReveal && !isStressMode && splashShownAt !== null) {
    const remaining = SPLASH_MIN_DISPLAY_MS - (Date.now() - splashShownAt);
    if (remaining > 0) {
      if (!splashFloorTimer) {
        splashFloorTimer = setTimeout(() => {
          splashFloorTimer = null;
          tryCompleteStartupGate(true);
        }, remaining);
      }
      return;
    }
  }

  clearSplashFloorTimer();
  revealMainWindowAfterStartup();
}

function showMainWindow(): void {
  if (!startupRevealed && !isStressMode) {
    suppressAutoReveal = false;
    if (mainWindowReadyToShow && (engineReadyGatePassed || allowOfflineReveal)) {
      tryCompleteStartupGate(true);
    } else {
      ensureSplashWindow();
    }
    return;
  }

  if (isMiniMode) {
    setMiniMode(false);
    return;
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow(true);
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindow(): void {
  if (!startupRevealed && !isStressMode) {
    suppressAutoReveal = false;
    ensureSplashWindow();
    return;
  }

  if (isMiniMode && miniWindow && !miniWindow.isDestroyed()) {
    if (miniWindow.isVisible()) {
      miniWindow.hide();
    } else {
      miniWindow.setAlwaysOnTop(true, 'floating');
      miniWindow.show();
      miniWindow.focus();
    }
    return;
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow(true);
    return;
  }
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
    mainWindow.hide();
  } else {
    showMainWindow();
  }
}

function setMiniMode(enabled: boolean): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return isMiniMode;
  }
  if (!startupRevealed && !isStressMode) {
    return false;
  }
  if (enabled === isMiniMode) {
    if (enabled && miniWindow && !miniWindow.isDestroyed()) {
      miniWindow.setAlwaysOnTop(true, 'floating');
      miniWindow.show();
    }
    return isMiniMode;
  }

  if (enabled) {
    isMiniMode = true;
    mainWindow.webContents.send('window:mini-mode-changed', true);
    mainWindow.webContents.send('mini-player:request-state');
    trayController?.setMiniMode(true);

    // CRITICAL AUDIO SAFETY: Hide mainWindow (never destroy it) so LocalAudioEngine Web Audio plays glitch-free!
    mainWindow.hide();

    if (miniWindow && !miniWindow.isDestroyed()) {
      miniWindow.setAlwaysOnTop(true, 'floating');
      if (latestMiniPlayerState) {
        miniWindow.webContents.send('mini-player:state', latestMiniPlayerState);
      }
      miniWindow.show();
    } else {
      const created = createMiniWindow({
        iconPath: resolveAppIconPath(),
        theme: prefsStore?.get().theme,
        shouldShowOnReady: () => isMiniMode && !isQuitting,
        onReadyToSync: (win) => {
          if (latestMiniPlayerState && !win.isDestroyed()) {
            win.webContents.send('mini-player:state', latestMiniPlayerState);
          }
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('mini-player:request-state');
          }
        },
        onUserClose: () => {
          if (isQuitting) {
            closeMiniWindowSilently(miniWindow);
            return;
          }
          setMiniMode(false);
        },
        onClosed: () => {
          if (miniWindow === created) {
            miniWindow = null;
          }
        },
      });
      miniWindow = created;
    }
  } else {
    isMiniMode = false;
    closeMiniWindowSilently(miniWindow);
    miniWindow = null;

    mainWindow.webContents.send('window:mini-mode-changed', false);
    trayController?.setMiniMode(false);

    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
  }

  return isMiniMode;
}

function toggleMiniModeFromSystem(): void {
  if (!startupRevealed && !isStressMode) {
    suppressAutoReveal = false;
    ensureSplashWindow();
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow(true);
  }
  setMiniMode(!isMiniMode);
}

function createMainWindow(forceShow = false): BrowserWindow {
  const prefs = prefsStore!.get();
  syncNativeTheme(prefs.theme);

  const isDark = prefs.theme === 'dark' || prefs.theme === 'glass-dark';
  const useGlass =
    (prefs.theme === 'glass-light' || prefs.theme === 'glass-dark') && !prefs.performanceMode;

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: NORMAL_MIN_WIDTH,
    minHeight: NORMAL_MIN_HEIGHT,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          thickFrame: true,
          roundedCorners: true,
          transparent: false,
          hasShadow: true,
          backgroundColor: useGlass ? '#00000000' : isDark ? '#101012' : '#EAEAEA',
          backgroundMaterial: (useGlass ? 'acrylic' : 'none') as 'acrylic' | 'none',
        }
      : {
          frame: false,
          transparent: true,
          backgroundColor: '#00000000',
          hasShadow: true,
        }),
    show: false,
    title: 'SpotiMobai',
    icon: resolveAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow = win;
  mainWindowReadyToShow = false;
  isMiniMode = false;

  applyWindowMaterial(win, prefs);

  win.once('ready-to-show', () => {
    mainWindowReadyToShow = true;
    if (isStressMode || (forceShow && startupRevealed)) {
      startupRevealed = true;
      win.show();
      win.focus();
      return;
    }
    tryCompleteStartupGate();
  });

  win.on('maximize', () => {
    win.webContents.send('window:maximized-changed', true);
  });

  win.on('unmaximize', () => {
    win.webContents.send('window:maximized-changed', false);
  });

  const emitVisibility = (visible: boolean): void => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:visibility-changed', visible);
    }
  };

  let blurPowerTimer: ReturnType<typeof setTimeout> | null = null;
  let lastLowPower = false;
  const emitPowerState = (lowPower: boolean): void => {
    if (blurPowerTimer) {
      clearTimeout(blurPowerTimer);
      blurPowerTimer = null;
    }
    if (lowPower === lastLowPower) return;
    lastLowPower = lowPower;
    if (!win.isDestroyed()) {
      win.webContents.send('window:power-state-changed', lowPower);
    }
  };

  const scheduleBlurLowPower = (): void => {
    if (blurPowerTimer) clearTimeout(blurPowerTimer);
    blurPowerTimer = setTimeout(() => {
      blurPowerTimer = null;
      if (!win.isDestroyed() && (!win.isFocused() || !win.isVisible() || win.isMinimized())) {
        emitPowerState(true);
      }
    }, 150);
  };

  win.on('hide', () => {
    emitVisibility(false);
    emitPowerState(true);
  });
  win.on('minimize', () => {
    emitVisibility(false);
    emitPowerState(true);
  });
  win.on('blur', () => {
    scheduleBlurLowPower();
  });
  win.on('show', () => {
    emitVisibility(true);
    emitPowerState(false);
  });
  win.on('restore', () => {
    emitVisibility(true);
    emitPowerState(false);
  });
  win.on('focus', () => {
    emitPowerState(false);
  });

  win.on('close', (event) => {
    if (!isQuitting && prefsStore?.get().minimizeToTray) {
      event.preventDefault();
      win.hide();
    } else {
      isQuitting = true;
    }
  });

  win.on('closed', () => {
    clearRevealFadeTimer();
    clearSplashFloorTimer();
    closeMiniWindowSilently(miniWindow);
    miniWindow = null;
    closeSplashWindowSilently(splashWindow);
    splashWindow = null;
    if (mainWindow === win) {
      mainWindow = null;
      mainWindowReadyToShow = false;
      isMiniMode = false;
      trayController?.setMiniMode(false);
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize();
  });

  ipcMain.handle('window:toggle-maximize', () => {
    if (!mainWindow || isMiniMode) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });

  ipcMain.handle('window:close', () => {
    if (!mainWindow) return;
    const prefs = prefsStore!.get();
    if (prefs.minimizeToTray && !isQuitting) {
      mainWindow.hide();
    } else {
      isQuitting = true;
      mainWindow.close();
      app.quit();
    }
  });

  ipcMain.handle('window:is-maximized', () => {
    return mainWindow?.isMaximized() ?? false;
  });

  ipcMain.handle('window:set-mini-mode', (_event, enabled: boolean) => {
    return setMiniMode(Boolean(enabled));
  });

  ipcMain.handle('window:is-mini-mode', () => {
    return isMiniMode;
  });

  ipcMain.handle('theme:set-native', (_event, theme: ThemeMode) => {
    const validTheme: ThemeMode =
      theme === 'dark' || theme === 'glass-dark' || theme === 'glass-light' || theme === 'light'
        ? theme
        : 'light';
    syncNativeTheme(validTheme);
    if (mainWindow && !mainWindow.isDestroyed() && prefsStore) {
      applyWindowMaterial(mainWindow, { ...prefsStore.get(), theme: validTheme });
    }
    return nativeTheme.themeSource;
  });

  ipcMain.handle('preferences:get', () => {
    const prefs = prefsStore!.get();
    const runtime = engineHost?.getRuntimeUrl();
    if (runtime?.port && runtime.bridgeUrl && runtime.bridgeUrl !== prefs.bridgeUrl) {
      return {
        ...prefs,
        bridgeUrl: runtime.bridgeUrl,
        bridgeToken: runtime.bridgeToken || prefs.bridgeToken,
      };
    }
    return prefs;
  });

  ipcMain.handle('preferences:set', (_event, patch: Partial<DesktopPreferences>) => {
    const next = prefsStore!.set(patch ?? {});
    if (mainWindow && !mainWindow.isDestroyed()) {
      applyWindowMaterial(mainWindow, next);
    }
    if (patch?.hotkeys !== undefined || patch?.globalMediaKeysEnabled !== undefined) {
      hotkeyManager?.register(next.hotkeys, next.globalMediaKeysEnabled);
    }
    return next;
  });

  ipcMain.handle('backend:get-status', (): EngineStartupStatus => {
    return (
      engineHost?.getStatus() ?? {
        stage: 'initializing-engine',
        message: 'Initializing audio engine…',
        progress: 0.15,
      }
    );
  });

  ipcMain.handle('backend:restart', async (): Promise<EngineStartupStatus> => {
    if (!engineHost) {
      return {
        stage: 'failed',
        message: 'Audio engine host unavailable.',
        progress: 0,
        code: 'ENGINE_INIT_ERROR',
      };
    }
    const p = prefsStore!.get();
    const result = await engineHost.restart(p.bridgeUrl, p.bridgeToken);
    if (result.stage === 'ready') {
      engineReadyGatePassed = true;
      tryCompleteStartupGate();
    }
    return result;
  });

  ipcMain.handle('backend:get-logs', (): string[] => {
    return engineHost?.getRecentLogs(120) ?? [];
  });

  ipcMain.handle('audio-source:get-status', (): AudioEngineStatus => {
    if (engineHost) {
      return engineHost.getAudioSourceStatus();
    }
    return {
      state: 'initializing',
      primaryEngine: 'youtubei',
      innertubeReady: false,
      ytDlpReady: false,
      ytDlpVersion: null,
      ytDlpSource: 'missing',
      ytDlpPath: null,
      soundcloudReady: false,
      spotifyMode: 'public',
      proxyPort: null,
      activeYtDlpProcesses: 0,
    };
  });

  ipcMain.handle(
    'audio-source:search',
    async (
      _event,
      query: string,
      source: SearchFilterSource = 'all',
      limit = 15,
    ): Promise<SearchResult> => {
      if (!engineHost) {
        return {
          source: source ?? 'all',
          loadType: 'error',
          tracks: [],
          providerErrors: { engine: 'Audio engine unavailable.' },
        };
      }
      return engineHost.search(query, source, limit);
    },
  );

  ipcMain.handle(
    'audio-source:resolve-url',
    async (_event, url: string): Promise<AudioSourceUrlResolution> => {
      if (!engineHost) {
        return { source: 'url', loadType: 'empty', playlistName: null, tracks: [] };
      }
      return engineHost.resolveUrl(url);
    },
  );

  ipcMain.handle(
    'audio-source:check-ytdlp-update',
    async (): Promise<YtDlpCheckUpdateResponse> => {
      if (!engineHost) {
        return {
          currentVersion: null,
          latestVersion: null,
          updateAvailable: false,
          source: 'missing',
          releaseUrl: null,
        };
      }
      return engineHost.checkYtDlpUpdate();
    },
  );

  ipcMain.handle('audio-source:update-ytdlp', async (): Promise<YtDlpUpdateResponse> => {
    if (!engineHost) {
      return {
        updated: false,
        previousVersion: null,
        version: null,
        path: null,
        source: 'missing',
        message: 'Audio engine unavailable.',
      };
    }
    return engineHost.updateYtDlp();
  });

  ipcMain.handle('audio-source:get-runtime-url', (): AudioSourceRuntimeUrl => {
    if (engineHost) {
      return engineHost.getRuntimeUrl();
    }
    const prefs = prefsStore!.get();
    return {
      bridgeUrl: prefs.bridgeUrl,
      bridgeToken: prefs.bridgeToken,
      host: '127.0.0.1',
      port: null,
    };
  });

  ipcMain.handle('splash:set-expanded', (_event, expanded: boolean) => {
    setSplashExpanded(splashWindow, Boolean(expanded));
  });

  ipcMain.handle('splash:abort', () => {
    isQuitting = true;
    clearRevealFadeTimer();
    clearSplashFloorTimer();
    closeSplashWindowSilently(splashWindow);
    splashWindow = null;
    app.quit();
  });

  ipcMain.handle('splash:open-offline', () => {
    allowOfflineReveal = true;
    suppressAutoReveal = false;
    clearSplashFloorTimer();
    if (!mainWindow || mainWindow.isDestroyed()) {
      createMainWindow(true);
    }
    tryCompleteStartupGate(true);
  });

  ipcMain.on('mini-player:state-update', (_event, state: MiniPlayerStateSnapshot) => {
    if (!state || typeof state !== 'object') return;
    latestMiniPlayerState = state;
    if (miniWindow && !miniWindow.isDestroyed()) {
      miniWindow.webContents.send('mini-player:state', state);
    }
  });

  ipcMain.handle('mini-player:get-state', (): MiniPlayerStateSnapshot | null => {
    return latestMiniPlayerState;
  });

  ipcMain.handle('mini-player:command', (_event, command: MiniPlayerCommand) => {
    if (!command || typeof command !== 'object') return;
    if (command.type === 'expand') {
      setMiniMode(false);
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('mini-player:command', command);
    }
  });

  ipcMain.handle('hotkeys:register', (_event, config: HotkeysConfig, enabled: boolean) => {
    if (!hotkeyManager) {
      return { ok: false, failed: [] };
    }
    return hotkeyManager.register(config, Boolean(enabled));
  });

  ipcMain.handle('dialog:pick-music-folder', async () => {
    const targetWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const options: Electron.OpenDialogOptions = {
      title: 'Select Local Music Folder',
      properties: ['openDirectory'],
    };
    const result = targetWindow
      ? await dialog.showOpenDialog(targetWindow, options)
      : await dialog.showOpenDialog(options);

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle('shell:open-external', async (_event, url: string) => {
    if (typeof url !== 'string') return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('shell:open-cache-folder', async () => {
    try {
      const dir = getMediaCacheDir();
      fs.mkdirSync(dir, { recursive: true });
      const errMsg = await shell.openPath(dir);
      return errMsg === '';
    } catch {
      return false;
    }
  });

  ipcMain.on('tray:update-state', (_event, state: TrayState) => {
    trayController?.updateState(state);
  });

  ipcMain.handle('system:get-default-music-dir', () => {
    return app.getPath('music');
  });

  ipcMain.handle('backgrounds:pick-and-import', async () => {
    const targetWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const options: Electron.OpenDialogOptions = {
      title: 'Choose Live or Custom Background',
      properties: ['openFile'],
      filters: [
        {
          name: 'Live & Custom Backgrounds',
          extensions: ['mp4', 'm4v', 'webm', 'gif', 'webp', 'png', 'jpg', 'jpeg'],
        },
        { name: 'Live Videos', extensions: ['mp4', 'm4v', 'webm'] },
        { name: 'Images & Animated GIFs', extensions: ['gif', 'webp', 'png', 'jpg', 'jpeg'] },
      ],
    };
    const result = targetWindow
      ? await dialog.showOpenDialog(targetWindow, options)
      : await dialog.showOpenDialog(options);

    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }

    const sourcePath = result.filePaths[0];
    try {
      const stat = await fs.promises.stat(sourcePath);
      if (!stat.isFile()) {
        return { ok: false, error: 'Selected path is not a file.' };
      }
      if (stat.size === 0) {
        return { ok: false, error: 'Selected file is empty.' };
      }

      const headerBuf = await readHeaderBytes(sourcePath, 4096);
      const magic = detectBgMediaMagic(headerBuf);
      if (!magic) {
        return {
          ok: false,
          error: 'Unsupported media file (MP4, WebM, GIF, WebP, PNG, or JPEG required).',
        };
      }

      const maxBytes =
        magic.mediaType === 'video' ? MAX_CUSTOM_BG_VIDEO_BYTES : MAX_CUSTOM_BG_IMAGE_BYTES;
      if (stat.size > maxBytes) {
        return {
          ok: false,
          error:
            magic.mediaType === 'video'
              ? 'Live video background must be under 150 MB.'
              : 'Image or GIF background must be under 25 MB.',
        };
      }

      const bgDir = getBackgroundsDir();
      await fs.promises.mkdir(bgDir, { recursive: true });

      let fileName = '';
      let finalMime = magic.mime;
      let sizeBytes = stat.size;
      let width = 0;
      let height = 0;
      let fallbackDataUrl: string | null = null;

      if (magic.mediaType === 'video') {
        const hash = (await sha1File(sourcePath)).slice(0, 12);
        fileName = `bg-${hash}.${magic.ext}`;
        const destPath = path.join(bgDir, fileName);
        await fs.promises.copyFile(sourcePath, destPath);
      } else {
        const rawBuffer = await fs.promises.readFile(sourcePath);
        let finalBuffer: Buffer = rawBuffer;
        let finalExt = magic.ext;

        // Downscale oversized static images (> 2560px) while keeping animated GIF/WebP intact
        if (!magic.animated) {
          try {
            const img = nativeImage.createFromBuffer(rawBuffer);
            if (!img.isEmpty()) {
              const size = img.getSize();
              width = size.width;
              height = size.height;
              const maxDim = Math.max(size.width, size.height);
              if (maxDim > MAX_CUSTOM_BG_DIM) {
                const scale = MAX_CUSTOM_BG_DIM / maxDim;
                const targetW = Math.max(1, Math.round(size.width * scale));
                const targetH = Math.max(1, Math.round(size.height * scale));
                const resized = img.resize({ width: targetW, height: targetH, quality: 'good' });
                if (!resized.isEmpty()) {
                  if (magic.ext === 'png') {
                    finalBuffer = resized.toPNG();
                    finalMime = 'image/png';
                    finalExt = 'png';
                  } else {
                    finalBuffer = resized.toJPEG(90);
                    finalMime = 'image/jpeg';
                    finalExt = 'jpg';
                  }
                  width = targetW;
                  height = targetH;
                }
              }
            }
          } catch {
            // Fall back to raw validated bytes
          }
        }

        const hash = crypto.createHash('sha1').update(finalBuffer).digest('hex').slice(0, 12);
        fileName = `bg-${hash}.${finalExt}`;
        const destPath = path.join(bgDir, fileName);
        await fs.promises.writeFile(destPath, finalBuffer);
        sizeBytes = finalBuffer.byteLength;
        fallbackDataUrl = `data:${finalMime};base64,${finalBuffer.toString('base64')}`;
      }

      // Clean up old bg-* files so userData doesn't accumulate orphaned backgrounds
      try {
        const existing = await fs.promises.readdir(bgDir);
        for (const name of existing) {
          if (name !== fileName && name.startsWith('bg-')) {
            await fs.promises.unlink(path.join(bgDir, name)).catch(() => {});
          }
        }
      } catch {
        // Non-critical cleanup
      }

      const activeMeta = {
        fileName,
        mime: finalMime,
        mediaType: magic.mediaType,
        sizeBytes,
        updatedAtMs: Date.now(),
        animated: magic.animated,
      };
      await fs.promises
        .writeFile(path.join(bgDir, 'active.json'), JSON.stringify(activeMeta, null, 2), 'utf8')
        .catch(() => undefined);

      const mediaUrl = buildDesktopBgUrl(fileName) ?? fallbackDataUrl;
      if (!mediaUrl) {
        return { ok: false, error: 'Local media server is not ready yet. Please try again.' };
      }

      return {
        ok: true,
        fileName,
        dataUrl: mediaUrl,
        mediaType: magic.mediaType,
        mimeType: finalMime,
        sizeBytes,
        animated: magic.animated,
        width,
        height,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to import background.',
      };
    }
  });

  ipcMain.handle('backgrounds:read-data-url', async (_event, rawFileName: string) => {
    if (typeof rawFileName !== 'string' || !rawFileName.trim()) return null;
    const safeName = path.basename(rawFileName.trim());
    if (!/^(?:bg-[a-f0-9]{8,40}|lib-[a-z0-9._-]+)\.(png|jpg|jpeg|webp|gif|mp4|m4v|webm)$/i.test(safeName)) {
      return null;
    }
    try {
      const fullPath = path.join(getBackgroundsDir(), safeName);
      const stat = await fs.promises.stat(fullPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_CUSTOM_BG_VIDEO_BYTES) {
        return null;
      }
      const liveUrl = buildDesktopBgUrl(safeName);
      if (liveUrl) return liveUrl;

      // Base64 fallback only for small images when bridge is not running
      if (stat.size <= MAX_CUSTOM_BG_IMAGE_BYTES) {
        const buf = await fs.promises.readFile(fullPath);
        const magic = detectBgMediaMagic(buf);
        if (magic && magic.mediaType === 'image') {
          return `data:${magic.mime};base64,${buf.toString('base64')}`;
        }
      }
      return null;
    } catch {
      return null;
    }
  });

  ipcMain.handle('backgrounds:get-active-meta', async () => {
    try {
      const bgDir = getBackgroundsDir();
      const raw = await fs.promises.readFile(path.join(bgDir, 'active.json'), 'utf8');
      const meta = JSON.parse(raw) as {
        fileName?: string;
        mime?: string;
        mediaType?: 'image' | 'video';
        animated?: boolean;
      };
      if (!meta?.fileName) return { active: false };
      const fullPath = path.join(bgDir, path.basename(meta.fileName));
      if (!fs.existsSync(fullPath)) return { active: false };
      const dataUrl = buildDesktopBgUrl(meta.fileName);
      return {
        active: true,
        fileName: meta.fileName,
        dataUrl: dataUrl ?? undefined,
        mediaType: meta.mediaType ?? (/\.(mp4|m4v|webm)$/i.test(meta.fileName) ? 'video' : 'image'),
        mimeType: meta.mime,
        animated: meta.animated,
      };
    } catch {
      return { active: false };
    }
  });

  ipcMain.handle('backgrounds:list-library', async () => {
    try {
      const bgDir = getBackgroundsDir();
      const raw = await fs.promises.readFile(path.join(bgDir, 'library.json'), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item && typeof item === 'object' && typeof (item as { fileName?: unknown }).fileName === 'string'),
        )
        .map((item) => {
          const fileName = path.basename(String(item.fileName));
          const mediaType: 'image' | 'video' =
            item.mediaType === 'video' || /\.(mp4|m4v|webm)$/i.test(fileName) ? 'video' : 'image';
          return {
            id: typeof item.id === 'string' ? item.id : fileName,
            label: typeof item.label === 'string' ? item.label : fileName,
            subtitle: typeof item.subtitle === 'string' ? item.subtitle : undefined,
            fileName,
            dataUrl: buildDesktopBgUrl(fileName) ?? '',
            mediaType,
            mimeType:
              typeof item.mimeType === 'string'
                ? item.mimeType
                : mediaType === 'video'
                  ? 'video/mp4'
                  : 'image/png',
            sizeBytes: typeof item.sizeBytes === 'number' ? item.sizeBytes : undefined,
            animated: typeof item.animated === 'boolean' ? item.animated : mediaType === 'video',
          };
        })
        .filter((item) => Boolean(item.dataUrl) && fs.existsSync(path.join(bgDir, item.fileName)));
    } catch {
      return [];
    }
  });

  ipcMain.handle('backgrounds:clear', async () => {
    try {
      const bgDir = getBackgroundsDir();
      const names = await fs.promises.readdir(bgDir).catch(() => [] as string[]);
      for (const name of names) {
        if (name.startsWith('bg-') || name === 'active.json') {
          await fs.promises.unlink(path.join(bgDir, name)).catch(() => {});
        }
      }
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('image:fetch-data-url', async (_event, rawUrl: string) => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }

      const normalizedUrl = parsed.toString();
      const cacheDir = getArtworkCacheDir();
      const hash = crypto.createHash('sha1').update(normalizedUrl).digest('hex');
      const binPath = path.join(cacheDir, `${hash}.bin`);
      const metaPath = path.join(cacheDir, `${hash}.json`);

      try {
        const [metaRaw, bytes] = await Promise.all([
          fs.promises.readFile(metaPath, 'utf8'),
          fs.promises.readFile(binPath),
        ]);
        const meta = JSON.parse(metaRaw) as { mimeType?: unknown };
        const cachedMime = typeof meta?.mimeType === 'string' ? meta.mimeType : '';
        if (cachedMime.startsWith('image/') && bytes.byteLength > 0 && bytes.byteLength <= MAX_IMAGE_BYTES) {
          const now = new Date();
          void fs.promises.utimes(binPath, now, now).catch(() => {});
          return `data:${cachedMime};base64,${bytes.toString('base64')}`;
        }
      } catch {
        // Cache miss or corrupt entry; fall through to network fetch
      }

      const headers: Record<string, string> = {
        Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8',
      };

      const prefs = prefsStore!.get();
      const runtime = engineHost?.getRuntimeUrl();
      const activeBridgeUrl = runtime?.bridgeUrl || prefs.bridgeUrl;
      const activeBridgeToken = runtime?.bridgeToken || prefs.bridgeToken;
      if (
        activeBridgeToken &&
        (normalizedUrl.startsWith(activeBridgeUrl) || normalizedUrl.startsWith(prefs.bridgeUrl))
      ) {
        headers['X-Kaijin-Token'] = activeBridgeToken;
      }

      const response = await fetch(normalizedUrl, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return null;

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const len = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(len) && len > MAX_IMAGE_BYTES) {
          return null;
        }
      }

      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_IMAGE_BYTES) {
        return null;
      }

      const rawContentType = response.headers.get('content-type') ?? 'image/jpeg';
      const mimeType = rawContentType.split(';')[0]?.trim() || 'image/jpeg';
      if (!mimeType.startsWith('image/')) {
        return null;
      }

      const buffer = Buffer.from(arrayBuffer);
      try {
        await fs.promises.mkdir(cacheDir, { recursive: true });
        await Promise.all([
          fs.promises.writeFile(binPath, buffer),
          fs.promises.writeFile(metaPath, JSON.stringify({ mimeType }), 'utf8'),
        ]);
        void pruneArtworkCache(cacheDir);
      } catch {
        // Ignore disk cache write errors
      }

      const base64 = buffer.toString('base64');
      return `data:${mimeType};base64,${base64}`;
    } catch {
      return null;
    }
  });
}

// Single-instance lock
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('before-quit', (event) => {
    isQuitting = true;
    clearRevealFadeTimer();
    clearSplashFloorTimer();
    closeMiniWindowSilently(miniWindow);
    miniWindow = null;
    closeSplashWindowSilently(splashWindow);
    splashWindow = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:before-quit');
    }
    trayController?.destroy();

    if (!quitShutdownCompleted) {
      event.preventDefault();
      if (!quitShutdownStarted) {
        quitShutdownStarted = true;
        const stopPromise = engineHost ? engineHost.stop() : Promise.resolve();
        void Promise.race([
          stopPromise.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, QUIT_SHUTDOWN_TIMEOUT_MS)),
        ]).finally(() => {
          quitShutdownCompleted = true;
          app.quit();
        });
      }
    }
  });

  app.on('will-quit', () => {
    hotkeyManager?.unregisterAll();
    engineHost?.forceKillSync();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && (isQuitting || !prefsStore?.get().minimizeToTray)) {
      app.quit();
    }
  });

  app.on('activate', () => {
    showMainWindow();
  });

  void app.whenReady().then(() => {
    // Efficiency Mode (Automatic): tell the renderer when the machine switches to battery.
    ipcMain.handle('power:get-battery-state', () => powerMonitor.isOnBatteryPower());
    const emitBatteryState = (onBattery: boolean): void => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('power:battery-state-changed', onBattery);
      }
    };
    powerMonitor.on('on-battery', () => emitBatteryState(true));
    powerMonitor.on('on-ac', () => emitBatteryState(false));

    session.defaultSession.setPermissionCheckHandler(
      (webContents, permission, requestingOrigin) => {
        const origin = requestingOrigin || webContents?.getURL() || '';
        const perm = permission as string;
        if (perm === 'media' || perm === 'audioCapture') {
          return isLocalOrigin(origin);
        }
        if (perm === 'clipboard-sanitized-write' || perm === 'clipboard-read') {
          return isLocalOrigin(origin);
        }
        return false;
      },
    );

    session.defaultSession.setPermissionRequestHandler(
      (webContents, permission, callback, details) => {
        const origin = details?.requestingUrl || webContents?.getURL() || '';
        const perm = permission as string;
        if (perm === 'media' || perm === 'audioCapture') {
          callback(isLocalOrigin(origin));
          return;
        }
        if (perm === 'clipboard-sanitized-write' || perm === 'clipboard-read') {
          callback(isLocalOrigin(origin));
          return;
        }
        callback(false);
      },
    );

    prefsStore = new PreferencesStore(appPaths.prefsPath);
    const initialPrefs = prefsStore.get();
    syncNativeTheme(initialPrefs.theme);
    suppressAutoReveal = Boolean(initialPrefs.startMinimized) && !isStressMode;

    engineHost = new EngineHost({
      appPaths,
      musicDir: app.getPath('music'),
      onStatusChange: (status: EngineStartupStatus) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('backend:status', status);
        }
        if (splashWindow && !splashWindow.isDestroyed()) {
          splashWindow.webContents.send('backend:status', status);
        }
        if (status.stage === 'ready') {
          engineReadyGatePassed = true;
          tryCompleteStartupGate();
        }
      },
    });

    hotkeyManager = new HotkeyManager((action: HotkeyAction) => {
      if (action === 'toggle-mini') {
        toggleMiniModeFromSystem();
        return;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('hotkey:action', action);
      }
    });
    hotkeyManager.register(initialPrefs.hotkeys, initialPrefs.globalMediaKeysEnabled);

    registerIpcHandlers();

    trayController = new TrayController({
      onOpenWindow: () => showMainWindow(),
      onToggleWindow: () => toggleMainWindow(),
      onToggleMiniMode: () => toggleMiniModeFromSystem(),
      onMediaAction: (action: TrayMediaAction) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tray:action', action);
        }
      },
      onQuit: () => {
        isQuitting = true;
        clearRevealFadeTimer();
        clearSplashFloorTimer();
        closeMiniWindowSilently(miniWindow);
        miniWindow = null;
        closeSplashWindowSilently(splashWindow);
        splashWindow = null;
        app.quit();
      },
    });
    trayController.init();

    // Cold launch: open compact 300x350 frameless splash window first (unless startMinimized or stress mode)
    if (!suppressAutoReveal && !isStressMode) {
      ensureSplashWindow();
    }

    // Create mainWindow hidden in background; it stays strictly hidden until BOTH ready-to-show AND real engine readiness pass (450ms anti-flicker floor)
    createMainWindow(isStressMode);
    void engineHost.ensureStarted(initialPrefs.bridgeUrl, initialPrefs.bridgeToken);
  });
}
