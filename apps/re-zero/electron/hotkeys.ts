import { globalShortcut } from 'electron';
import type { HotkeysConfig } from '@kaijin-re-zero/shared';

export type HotkeyAction = 'toggle' | 'next' | 'previous' | 'stop' | 'toggle-mini';

export interface HotkeyRegisterResult {
  ok: boolean;
  failed: string[];
}

const BINDING_MAP: ReadonlyArray<{
  key: keyof HotkeysConfig;
  action: HotkeyAction;
}> = [
  { key: 'playPause', action: 'toggle' },
  { key: 'next', action: 'next' },
  { key: 'previous', action: 'previous' },
  { key: 'stop', action: 'stop' },
  { key: 'miniPlayer', action: 'toggle-mini' },
];

export class HotkeyManager {
  private readonly onAction: (action: HotkeyAction) => void;

  constructor(onAction: (action: HotkeyAction) => void) {
    this.onAction = onAction;
  }

  register(config: HotkeysConfig, enabled: boolean): HotkeyRegisterResult {
    this.unregisterAll();

    if (!enabled) {
      return { ok: true, failed: [] };
    }

    const failed: string[] = [];

    for (const { key, action } of BINDING_MAP) {
      const accelerator = typeof config?.[key] === 'string' ? config[key].trim() : '';
      if (!accelerator) {
        continue;
      }

      try {
        const success = globalShortcut.register(accelerator, () => {
          this.onAction(action);
        });
        if (!success) {
          failed.push(key);
        }
      } catch {
        failed.push(key);
      }
    }

    return {
      ok: failed.length === 0,
      failed,
    };
  }

  unregisterAll(): void {
    try {
      globalShortcut.unregisterAll();
    } catch {
      // Ignore if app is not ready or already shutting down
    }
  }
}
