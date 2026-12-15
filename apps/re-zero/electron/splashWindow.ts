import path from 'node:path';
import { BrowserWindow, screen, shell } from 'electron';
import type { ThemeMode } from '@kaijin-re-zero/shared';

export const SPLASH_WIDTH = 300;
export const SPLASH_COMPACT_HEIGHT = 350;
export const SPLASH_EXPANDED_HEIGHT = 460;

export interface CreateSplashWindowOptions {
  iconPath?: string;
  theme?: ThemeMode;
  shouldShowOnReady: () => boolean;
  onShown?: () => void;
  onUserAbort: () => void;
  onClosed: () => void;
}

const programmaticCloseSet = new WeakSet<BrowserWindow>();

export function clampSplashY(
  y: number,
  height: number,
  workArea: Electron.Rectangle,
): number {
  const minY = workArea.y + 8;
  const maxY = Math.max(minY, workArea.y + workArea.height - height - 8);
  return Math.max(minY, Math.min(maxY, y));
}

export function createSplashWindow(options: CreateSplashWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    width: SPLASH_WIDTH,
    height: SPLASH_COMPACT_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    hasShadow: false,
    thickFrame: false,
    alwaysOnTop: false,
    center: true,
    skipTaskbar: false,
    show: false,
    title: 'SpotiMobai',
    icon: options.iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => {
    if (!win.isDestroyed() && options.shouldShowOnReady()) {
      win.show();
      win.focus();
      options.onShown?.();
    }
  });

  win.on('close', () => {
    if (!programmaticCloseSet.has(win)) {
      options.onUserAbort();
    }
  });

  win.on('closed', () => {
    programmaticCloseSet.delete(win);
    options.onClosed();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  const query: Record<string, string> = { mode: 'splash' };
  if (options.theme) {
    query.theme = options.theme;
  }
  if (devServerUrl) {
    const cleanDevUrl = devServerUrl.replace(/\/+$/, '');
    const params = new URLSearchParams(query).toString();
    void win.loadURL(`${cleanDevUrl}/?${params}`);
  } else {
    void win.loadFile(path.join(__dirname, '../dist/index.html'), {
      query,
    });
  }

  return win;
}

export function setSplashExpanded(win: BrowserWindow | null, expanded: boolean): void {
  if (!win || win.isDestroyed()) return;
  const targetHeight = expanded ? SPLASH_EXPANDED_HEIGHT : SPLASH_COMPACT_HEIGHT;
  const bounds = win.getBounds();
  if (bounds.height === targetHeight && bounds.width === SPLASH_WIDTH) {
    return;
  }

  const display = screen.getDisplayMatching(bounds);
  const deltaY = Math.round((targetHeight - bounds.height) / 2);
  const nextY = clampSplashY(bounds.y - deltaY, targetHeight, display.workArea);

  win.setResizable(true);
  win.setBounds(
    {
      x: bounds.x,
      y: nextY,
      width: SPLASH_WIDTH,
      height: targetHeight,
    },
    false,
  );
  win.setResizable(false);
}

export function closeSplashWindowSilently(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  programmaticCloseSet.add(win);
  win.close();
}
