import path from 'node:path';
import { BrowserWindow, screen, shell } from 'electron';
import type { ThemeMode } from '@kaijin-re-zero/shared';

export const MINI_WINDOW_WIDTH = 416;
export const MINI_WINDOW_HEIGHT = 92;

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

export interface CreateMiniWindowOptions {
  iconPath?: string;
  theme?: ThemeMode;
  shouldShowOnReady: () => boolean;
  onUserClose: () => void;
  onClosed: () => void;
  onReadyToSync?: (win: BrowserWindow) => void;
}

const programmaticCloseSet = new WeakSet<BrowserWindow>();
let savedMiniPosition: { x: number; y: number } | null = null;

function resolveInitialMiniPosition(): { x: number; y: number } {
  if (savedMiniPosition) {
    const display = screen.getDisplayNearestPoint(savedMiniPosition);
    const wa = display.workArea;
    const minX = wa.x + 8;
    const maxX = Math.max(minX, wa.x + wa.width - MINI_WINDOW_WIDTH - 8);
    const minY = wa.y + 8;
    const maxY = Math.max(minY, wa.y + wa.height - MINI_WINDOW_HEIGHT - 8);
    return {
      x: Math.max(minX, Math.min(maxX, savedMiniPosition.x)),
      y: Math.max(minY, Math.min(maxY, savedMiniPosition.y)),
    };
  }

  const primary = screen.getPrimaryDisplay();
  const wa = primary.workArea;
  return {
    x: Math.max(wa.x + 12, wa.x + wa.width - MINI_WINDOW_WIDTH - 24),
    y: Math.max(wa.y + 12, wa.y + wa.height - MINI_WINDOW_HEIGHT - 24),
  };
}

export function createMiniWindow(options: CreateMiniWindowOptions): BrowserWindow {
  const pos = resolveInitialMiniPosition();

  const win = new BrowserWindow({
    width: MINI_WINDOW_WIDTH,
    height: MINI_WINDOW_HEIGHT,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    thickFrame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    show: false,
    title: 'SpotiMobai Mini Player',
    icon: options.iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  win.on('moved', () => {
    if (win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    savedMiniPosition = { x, y };
  });

  win.on('move', () => {
    if (win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    savedMiniPosition = { x, y };
  });

  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    options.onReadyToSync?.(win);
    if (options.shouldShowOnReady()) {
      win.setAlwaysOnTop(true, 'floating');
      win.show();
    }
  });

  win.on('close', (event) => {
    if (!programmaticCloseSet.has(win)) {
      event.preventDefault();
      options.onUserClose();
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
  const query: Record<string, string> = { mode: 'mini' };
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

export function closeMiniWindowSilently(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  programmaticCloseSet.add(win);
  win.close();
}
