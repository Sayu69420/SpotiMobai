import fs from 'node:fs';
import path from 'node:path';
import { Menu, Tray, nativeImage } from 'electron';
import { stripEmojis } from '@kaijin-re-zero/shared';

export type TrayMediaAction = 'toggle' | 'next' | 'previous';

export interface TrayState {
  connected: boolean;
  trackTitle?: string | null;
  playing?: boolean;
  isMini?: boolean;
}

export interface TrayControllerCallbacks {
  onOpenWindow: () => void;
  onToggleWindow: () => void;
  onToggleMiniMode: () => void;
  onMediaAction: (action: TrayMediaAction) => void;
  onQuit: () => void;
}

function truncateLabel(text: string, maxLen = 46): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export class TrayController {
  private tray: Tray | null = null;
  private state: TrayState = {
    connected: false,
    trackTitle: null,
    playing: false,
    isMini: false,
  };
  private readonly callbacks: TrayControllerCallbacks;

  constructor(callbacks: TrayControllerCallbacks) {
    this.callbacks = callbacks;
  }

  init(): void {
    if (this.tray) return;

    const iconPath = this.resolveTrayIconPath();
    const image = iconPath
      ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
      : nativeImage.createEmpty();

    this.tray = new Tray(image);
    this.tray.on('click', () => {
      this.callbacks.onOpenWindow();
    });
    this.tray.on('double-click', () => {
      this.callbacks.onOpenWindow();
    });

    this.refresh();
  }

  updateState(next: TrayState): void {
    this.state = {
      connected: Boolean(next.connected),
      trackTitle: next.trackTitle ?? null,
      playing: Boolean(next.playing),
      isMini: typeof next.isMini === 'boolean' ? next.isMini : this.state.isMini,
    };
    this.refresh();
  }

  setMiniMode(isMini: boolean): void {
    if (this.state.isMini === isMini) return;
    this.state = {
      ...this.state,
      isMini,
    };
    this.refresh();
  }

  destroy(): void {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }

  private resolveTrayIconPath(): string | null {
    const candidates = [
      path.join(__dirname, '../resources/tray-icon.png'),
      path.join(__dirname, '../resources/icon.png'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private refresh(): void {
    if (!this.tray) return;

    const cleanTitle = this.state.trackTitle ? stripEmojis(this.state.trackTitle) : '';
    const statusLine = this.state.connected
      ? 'Spotibai — Connected to Kaijin'
      : 'Spotibai — Offline';
    const tooltip = cleanTitle
      ? `${statusLine}\n${this.state.playing ? 'Playing: ' : 'Paused: '}${cleanTitle}`
      : statusLine;

    this.tray.setToolTip(tooltip.slice(0, 127));

    const trackHeader = cleanTitle
      ? truncateLabel(`${this.state.playing ? 'Playing: ' : 'Paused: '}${cleanTitle}`)
      : this.state.connected
        ? 'Idle — No Track Playing'
        : 'Spotibai — Offline';

    const menu = Menu.buildFromTemplate([
      {
        label: trackHeader,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: this.state.playing ? 'Pause' : 'Play / Pause',
        enabled: this.state.connected,
        click: () => this.callbacks.onMediaAction('toggle'),
      },
      {
        label: 'Next Track',
        enabled: this.state.connected,
        click: () => this.callbacks.onMediaAction('next'),
      },
      {
        label: 'Previous Track',
        enabled: this.state.connected,
        click: () => this.callbacks.onMediaAction('previous'),
      },
      { type: 'separator' },
      {
        label: this.state.isMini ? 'Exit Mini-Player' : 'Mini-Player',
        type: 'checkbox',
        checked: Boolean(this.state.isMini),
        click: () => this.callbacks.onToggleMiniMode(),
      },
      {
        label: 'Show / Hide Spotibai',
        click: () => this.callbacks.onToggleWindow(),
      },
      { type: 'separator' },
      {
        label: 'Quit Spotibai',
        click: () => this.callbacks.onQuit(),
      },
    ]);

    this.tray.setContextMenu(menu);
  }
}
