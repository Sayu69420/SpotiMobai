import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LocalAudioEngine } from '../src/lib/localAudioEngine.ts';

class MockSeekAudioElement {
  crossOrigin = '';
  preload = '';
  src = '';
  volume = 1;
  playbackRate = 1;
  preservesPitch = true;
  paused = true;
  ended = false;
  readyState = 4;
  duration = 240;
  currentTime = 0;
  buffered = { length: 0, start: () => 0, end: () => 0 };
  error: MediaError | null = null;
  private listeners = new Map<string, Set<EventListener>>();

  getAttribute(name: string): string | null {
    return name === 'src' ? this.src || null : null;
  }

  removeAttribute(name: string): void {
    if (name === 'src') this.src = '';
  }

  load(): void {}

  async play(): Promise<void> {
    this.paused = false;
    this.emit('playing');
  }

  pause(): void {
    this.paused = true;
  }

  addEventListener(type: string, listener: EventListener, opts?: { signal?: AbortSignal }): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
    opts?.signal?.addEventListener('abort', () => {
      set?.delete(listener);
    });
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const fn of Array.from(this.listeners.get(type) ?? [])) {
      fn(new Event(type));
    }
  }
}

describe('LocalAudioEngine seek smoothness & buffering debounce', () => {
  it('suppresses buffering flash when a seek settles within 180ms and emits clean seeked state', async () => {
    const created: MockSeekAudioElement[] = [];
    const origAudio = globalThis.Audio;
    (globalThis as unknown as { Audio: unknown }).Audio = class extends MockSeekAudioElement {
      constructor() {
        super();
        created.push(this);
      }
    };

    const engine = new LocalAudioEngine();
    const bufferingEvents: boolean[] = [];
    const hints: string[] = [];
    const timeUpdates: number[] = [];

    try {
      engine.setCallbacks({
        onBufferingChange: (b) => bufferingEvents.push(b),
        onStateHint: (h) => hints.push(h),
        onTimeUpdate: (pos) => timeUpdates.push(pos),
      });

      await engine.loadAndPlay('http://127.0.0.1:4789/api/audio/stream?identifier=yt:test1234567');
      const activeEl = created[0]!;
      bufferingEvents.length = 0;
      hints.length = 0;
      timeUpdates.length = 0;

      // Simulate fast seek: waiting fires, then seeked arrives 30ms later (< 180ms debounce)
      engine.seek(95_000);
      activeEl.readyState = 2;
      activeEl.emit('waiting');
      await new Promise((r) => setTimeout(r, 30));
      activeEl.readyState = 4;
      activeEl.emit('seeked');
      await new Promise((r) => setTimeout(r, 210));

      assert.equal(
        bufferingEvents.includes(true),
        false,
        `Expected no buffering flash on fast seek, got ${JSON.stringify(bufferingEvents)}`,
      );
      assert.equal(hints.includes('buffering'), false);
      assert.equal(hints[hints.length - 1], 'playing');
      assert.ok(timeUpdates.includes(95_000));
    } finally {
      engine.destroy();
      (globalThis as unknown as { Audio: unknown }).Audio = origAudio;
    }
  });

  it('emits buffering if playback remains stalled past the 180ms debounce threshold', async () => {
    const created: MockSeekAudioElement[] = [];
    const origAudio = globalThis.Audio;
    (globalThis as unknown as { Audio: unknown }).Audio = class extends MockSeekAudioElement {
      constructor() {
        super();
        created.push(this);
      }
    };

    const engine = new LocalAudioEngine();
    const bufferingEvents: boolean[] = [];
    const hints: string[] = [];

    try {
      engine.setCallbacks({
        onBufferingChange: (b) => bufferingEvents.push(b),
        onStateHint: (h) => hints.push(h),
      });

      await engine.loadAndPlay('http://127.0.0.1:4789/api/audio/stream?identifier=yt:test1234567');
      const activeEl = created[0]!;
      bufferingEvents.length = 0;
      hints.length = 0;

      activeEl.readyState = 2;
      activeEl.emit('waiting');
      await new Promise((r) => setTimeout(r, 230));

      assert.equal(bufferingEvents.includes(true), true);
      assert.equal(hints.includes('buffering'), true);

      // Recovers cleanly when playing resumes
      activeEl.readyState = 4;
      activeEl.emit('playing');
      assert.equal(bufferingEvents[bufferingEvents.length - 1], false);
      assert.equal(hints[hints.length - 1], 'playing');
    } finally {
      engine.destroy();
      (globalThis as unknown as { Audio: unknown }).Audio = origAudio;
    }
  });
});
