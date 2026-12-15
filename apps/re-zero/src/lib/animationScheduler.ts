/**
 * One shared requestAnimationFrame loop for every continuous UI animation.
 *
 * - Runs only while at least one task is registered.
 * - Stops immediately when the document is hidden and restarts on return.
 * - Each task can cap its own frame rate (e.g. 30 FPS for decorative waves).
 */

export type AnimationFrameCallback = (now: number, dtMs: number) => void;

interface ScheduledTask {
  callback: AnimationFrameCallback;
  minIntervalMs: number;
  lastRun: number;
}

class AnimationScheduler {
  private tasks = new Map<number, ScheduledTask>();
  private nextId = 1;
  private rafId: number | null = null;
  private lastTs = 0;
  private listening = false;

  private readonly onVisibilityChange = (): void => {
    if (typeof document === 'undefined') return;
    if (document.hidden) {
      this.cancelFrame();
    } else if (this.tasks.size > 0) {
      this.scheduleFrame();
    }
  };

  /** Registers a per-frame task. Returns an unsubscribe function. */
  add(callback: AnimationFrameCallback, options?: { fps?: number }): () => void {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return () => undefined;
    }
    const fps = Math.max(1, Math.min(240, options?.fps ?? 60));
    const id = this.nextId++;
    this.tasks.set(id, { callback, minIntervalMs: 1000 / fps, lastRun: 0 });
    if (!this.listening) {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.listening = true;
    }
    this.scheduleFrame();
    return () => {
      this.tasks.delete(id);
      if (this.tasks.size === 0) this.teardown();
    };
  }

  private scheduleFrame(): void {
    if (this.rafId !== null || this.tasks.size === 0) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    this.lastTs = 0;
    this.rafId = window.requestAnimationFrame(this.tick);
  }

  private cancelFrame(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.lastTs = 0;
  }

  private teardown(): void {
    this.cancelFrame();
    if (this.listening && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
      this.listening = false;
    }
  }

  private readonly tick = (ts: number): void => {
    this.rafId = null;
    if (this.tasks.size === 0) return;
    if (typeof document !== 'undefined' && document.hidden) {
      this.lastTs = 0;
      return;
    }
    const dtMs = this.lastTs > 0 ? ts - this.lastTs : 16.7;
    this.lastTs = ts;
    for (const task of Array.from(this.tasks.values())) {
      if (task.lastRun > 0 && ts - task.lastRun < task.minIntervalMs - 1) continue;
      task.lastRun = ts;
      try {
        task.callback(ts, dtMs);
      } catch {
        // A failing animation must never stop the shared loop.
      }
    }
    if (this.tasks.size > 0) {
      this.rafId = window.requestAnimationFrame(this.tick);
    }
  };
}

export const animationScheduler = new AnimationScheduler();
