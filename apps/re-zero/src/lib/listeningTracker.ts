import type { ListeningCommitRequest, Track } from '@kaijin-re-zero/shared';
import {
  shouldAccumulateListeningTime,
  type PlayerMachineState,
} from './playerStateMachine.js';

/** Default play threshold for live streams / zero-duration tracks (30 seconds). */
export const STREAM_PLAY_THRESHOLD_MS = 30_000;

/** Minimum accumulated delta required for non-forced flushes (prevents noisy micro-writes). */
const MIN_COMMIT_DELTA_MS = 500;

/** Max single tick delta clamp (guards against OS sleep/hibernate clock jumps). */
const MAX_SINGLE_DELTA_MS = 5 * 60 * 1000;

export function getPlayCountThresholdMs(track: Pick<Track, 'durationMs'>): number {
  if (Number.isFinite(track.durationMs) && track.durationMs > 0) {
    return Math.round(track.durationMs * 0.5);
  }
  return STREAM_PLAY_THRESHOLD_MS;
}

export interface ListeningTrackerOptions {
  now?: () => number;
  idGenerator?: () => string;
}

/**
 * Tracks real wall-clock listening duration for the active playthrough, driven strictly
 * by `PlayerStateMachine`.
 *
 * Rules:
 * - Accumulates time ONLY while `shouldAccumulateListeningTime(state)` is true
 *   (`status === 'playing' && !isBuffering && currentTrack !== null`).
 * - Time spent paused, buffering, loading, ended, errored, or skipped via seeking adds 0 ms.
 * - 50% Play Rule: a track counts as 1 play (`countedPlay = true`) once accumulated real
 *   listening time reaches >= 50% of `track.durationMs` (or >= 30s for 0-duration streams),
 *   at most once per `playSessionId`.
 */
export class ListeningTracker {
  private readonly now: () => number;
  private readonly idGenerator: () => string;

  private playSessionId: string | null = null;
  private track: Track | null = null;
  private isAccumulating = false;
  private lastTickAt: number | null = null;
  private accumulatedMs = 0;
  private committedMs = 0;
  private countedPlay = false;
  private committedCountedPlay = false;
  private seq = 0;

  constructor(options: ListeningTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.idGenerator =
      options.idGenerator ?? (() => `ps-${Date.now()}-${++this.seq}-${Math.random().toString(36).slice(2, 8)}`);
  }

  private sampleElapsed(): void {
    if (!this.isAccumulating || this.lastTickAt === null || !this.track) return;
    const current = this.now();
    const rawDelta = current - this.lastTickAt;
    this.lastTickAt = current;
    if (rawDelta <= 0) return;

    const clamped = Math.min(rawDelta, MAX_SINGLE_DELTA_MS);
    this.accumulatedMs += clamped;

    if (!this.countedPlay && this.accumulatedMs >= getPlayCountThresholdMs(this.track)) {
      this.countedPlay = true;
    }
  }

  private buildCommitPayload(force = false): ListeningCommitRequest | null {
    if (!this.track || !this.playSessionId) return null;
    const deltaMs = Math.max(0, Math.round(this.accumulatedMs - this.committedMs));
    const newlyCounted = this.countedPlay && !this.committedCountedPlay;

    if (!newlyCounted) {
      if (force) {
        if (deltaMs <= 0) return null;
      } else if (deltaMs < MIN_COMMIT_DELTA_MS) {
        return null;
      }
    }

    const totalMs = Math.max(0, Math.round(this.accumulatedMs));
    this.committedMs = totalMs;
    if (this.countedPlay) {
      this.committedCountedPlay = true;
    }

    return {
      playSessionId: this.playSessionId,
      track: this.track,
      deltaListenedMs: deltaMs,
      totalListenedMs: totalMs,
      countedPlay: this.countedPlay,
    };
  }

  /**
   * Begins a brand-new playthrough for `track`, returning a final flush payload
   * for the previous playthrough if one had uncommitted listening time.
   */
  startSession(track: Track, initialState: PlayerMachineState): ListeningCommitRequest | null {
    const previousFlush = this.flush(true);

    this.playSessionId = this.idGenerator();
    this.track = track;
    this.accumulatedMs = 0;
    this.committedMs = 0;
    this.countedPlay = false;
    this.committedCountedPlay = false;

    const shouldPlay = shouldAccumulateListeningTime(initialState);
    this.isAccumulating = shouldPlay;
    this.lastTickAt = shouldPlay ? this.now() : null;

    return previousFlush;
  }

  /**
   * Synchronizes the tracker with a new `PlayerMachineState`.
   * Starts wall-clock accumulation when entering `playing`, stops and flushes
   * when leaving `playing` (pause, buffer, load, end, error, idle).
   */
  onStateChange(state: PlayerMachineState): ListeningCommitRequest | null {
    const shouldPlay = shouldAccumulateListeningTime(state);

    if (shouldPlay) {
      if (!this.isAccumulating) {
        this.isAccumulating = true;
        this.lastTickAt = this.now();
      } else {
        this.sampleElapsed();
      }
      return null;
    }

    // Leaving playing state: sample up to this exact moment and flush
    if (this.isAccumulating) {
      this.sampleElapsed();
      this.isAccumulating = false;
      this.lastTickAt = null;
      return this.buildCommitPayload(false);
    }

    return null;
  }

  /**
   * Called on seek: snapshots real time listened up to the seek moment and resets the
   * clock anchor so skipped audio duration is never added.
   */
  onSeek(): void {
    if (this.isAccumulating) {
      this.sampleElapsed();
      this.lastTickAt = this.now();
    }
  }

  /**
   * Flushes any uncommitted listening time (used on pause, skip, track change, stop, and app close).
   */
  flush(force = false): ListeningCommitRequest | null {
    if (this.isAccumulating) {
      this.sampleElapsed();
    }
    return this.buildCommitPayload(force);
  }

  getSnapshot(): {
    playSessionId: string | null;
    accumulatedMs: number;
    countedPlay: boolean;
    isAccumulating: boolean;
  } {
    if (this.isAccumulating) {
      this.sampleElapsed();
    }
    return {
      playSessionId: this.playSessionId,
      accumulatedMs: Math.round(this.accumulatedMs),
      countedPlay: this.countedPlay,
      isAccumulating: this.isAccumulating,
    };
  }
}
