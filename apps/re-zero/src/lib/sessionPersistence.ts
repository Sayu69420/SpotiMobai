import type { PlaybackSession } from '@kaijin-re-zero/shared';

export interface SessionPersistenceOptions {
  /** Minimum interval between periodic saves while playing (default 5000 ms). */
  periodicIntervalMs?: number;
  /** Debounce delay for discrete state mutations (default 400 ms). */
  discreteDebounceMs?: number;
  /** Async save handler (e.g. PUT /api/session). */
  onSave: (session: PlaybackSession) => void | Promise<void>;
  /** Synchronous close-time save handler (e.g. navigator.sendBeacon POST /api/session). */
  onBeaconSave?: (session: PlaybackSession) => boolean;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
}

/**
 * Produces a stable fingerprint of a PlaybackSession (excluding `updatedAt` and rounding
 * `positionMs` to 1-second buckets) so unchanged playback state never hammers SQLite.
 */
export function fingerprintSession(session: PlaybackSession): string {
  const posBucket = Math.floor(Math.max(0, session.positionMs) / 1000);
  return JSON.stringify({
    t: session.currentTrack?.identifier ?? null,
    p: posBucket,
    u: session.upcoming.map((x) => x.identifier),
    pr: session.previous.slice(0, 20).map((x) => x.identifier),
    l: session.loop,
    a: session.autoplay,
    v: session.volume,
    ep: session.eqPreset,
    eb: session.eqBands.map((b) => b.gain),
    af: session.activeFilters,
    fx: session.speedFx,
  });
}

/**
 * Coordinates throttled periodic saves (every 5s during playback), debounced discrete
 * saves (400ms on track/queue/volume/EQ/speed mutations), dirty-checking, and immediate
 * close-time beacon flushing without hammering the database.
 */
export class SessionPersistenceController {
  private readonly periodicIntervalMs: number;
  private readonly discreteDebounceMs: number;
  private readonly onSave: (session: PlaybackSession) => void | Promise<void>;
  private readonly onBeaconSave?: (session: PlaybackSession) => boolean;
  private readonly now: () => number;

  private lastSavedFingerprint: string | null = null;
  private lastSavedAt = 0;
  private latestSession: PlaybackSession | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(options: SessionPersistenceOptions) {
    this.periodicIntervalMs = options.periodicIntervalMs ?? 5_000;
    this.discreteDebounceMs = options.discreteDebounceMs ?? 400;
    this.onSave = options.onSave;
    this.onBeaconSave = options.onBeaconSave;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Called on high-frequency playback ticks (`timeupdate`).
   * Only writes if at least `periodicIntervalMs` has elapsed AND state changed.
   */
  notifyPeriodic(session: PlaybackSession): boolean {
    if (this.destroyed) return false;
    this.latestSession = session;
    const elapsed = this.now() - this.lastSavedAt;
    if (elapsed < this.periodicIntervalMs) {
      return false;
    }
    return this.commitIfDirty(session);
  }

  /**
   * Called on discrete user mutations (track change, queue edit, pause, volume, EQ, speed).
   * Debounces rapid bursts into a single write.
   */
  notifyDiscrete(session: PlaybackSession): void {
    if (this.destroyed) return;
    this.latestSession = session;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.latestSession && !this.destroyed) {
        this.commitIfDirty(this.latestSession);
      }
    }, this.discreteDebounceMs);
  }

  /**
   * Immediately flushes the latest session via `sendBeacon` (or falls back to `onSave`)
   * on window/app close.
   */
  flushOnClose(session?: PlaybackSession): boolean {
    const target = session ?? this.latestSession;
    if (!target) return false;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.latestSession = target;
    const fp = fingerprintSession(target);
    this.lastSavedFingerprint = fp;
    this.lastSavedAt = this.now();

    if (this.onBeaconSave) {
      const sent = this.onBeaconSave(target);
      if (sent) return true;
    }
    void this.onSave(target);
    return true;
  }

  /**
   * Seeds the controller's baseline fingerprint right after restoring a saved session
   * so we don't immediately re-write the exact state we just loaded.
   */
  markRestored(session: PlaybackSession): void {
    this.latestSession = session;
    this.lastSavedFingerprint = fingerprintSession(session);
    this.lastSavedAt = this.now();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private commitIfDirty(session: PlaybackSession): boolean {
    const fp = fingerprintSession(session);
    if (fp === this.lastSavedFingerprint) {
      return false;
    }
    this.lastSavedFingerprint = fp;
    this.lastSavedAt = this.now();
    void this.onSave(session);
    return true;
  }
}
