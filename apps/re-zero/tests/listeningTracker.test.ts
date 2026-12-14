import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Track } from '@kaijin-re-zero/shared';
import { ListeningTracker } from '../src/lib/listeningTracker.js';
import {
  createInitialMachineState,
  transitionPlayerMachine,
} from '../src/lib/playerStateMachine.js';

const FOUR_MINUTE_TRACK: Track = {
  encoded: 'enc-4min',
  identifier: 'track-4min',
  title: 'Four Minute Song',
  author: 'Studio Artist',
  durationMs: 240_000, // 4:00
  isStream: false,
  isSeekable: true,
  uri: 'https://example.com/4min',
  artworkUrl: null,
  source: 'youtube',
  localPath: null,
};

describe('ListeningTracker', () => {
  it('records exactly 1:23 (83,000 ms) of a 4:00 track with 0 counted plays', () => {
    let clock = 1_000_000;
    const tracker = new ListeningTracker({ now: () => clock, idGenerator: () => 'session-1' });

    let state = transitionPlayerMachine(createInitialMachineState(), {
      type: 'LOAD_TRACK',
      track: FOUR_MINUTE_TRACK,
      sessionId: 1,
    });
    tracker.startSession(FOUR_MINUTE_TRACK, state);

    // Loading takes 5s -> must add 0 ms
    clock += 5_000;
    state = transitionPlayerMachine(state, { type: 'PLAYING', sessionId: 1 });
    tracker.onStateChange(state);

    // Play for 83 seconds (1:23)
    clock += 83_000;
    state = transitionPlayerMachine(state, { type: 'PAUSE', sessionId: 1 });
    const commit = tracker.onStateChange(state);

    assert.ok(commit);
    assert.equal(commit.playSessionId, 'session-1');
    assert.equal(commit.totalListenedMs, 83_000);
    assert.equal(commit.deltaListenedMs, 83_000);
    assert.equal(commit.countedPlay, false);
  });

  it('excludes paused, buffering, and seek-skipped time completely', () => {
    let clock = 2_000_000;
    const tracker = new ListeningTracker({ now: () => clock, idGenerator: () => 'session-2' });

    let state = transitionPlayerMachine(createInitialMachineState(), {
      type: 'LOAD_TRACK',
      track: FOUR_MINUTE_TRACK,
      sessionId: 1,
    });
    tracker.startSession(FOUR_MINUTE_TRACK, state);

    // Start playing
    state = transitionPlayerMachine(state, { type: 'PLAYING', sessionId: 1 });
    tracker.onStateChange(state);

    // Listen 10s
    clock += 10_000;

    // Seek forward from 0:10 to 3:50 (220s skipped!)
    tracker.onSeek();
    state = transitionPlayerMachine(state, { type: 'SEEK', positionMs: 230_000, sessionId: 1 });

    // Buffering for 15s -> must add 0 ms
    state = transitionPlayerMachine(state, { type: 'BUFFERING_START', sessionId: 1 });
    const commitAtBuffer = tracker.onStateChange(state);
    assert.equal(commitAtBuffer?.totalListenedMs, 10_000);
    clock += 15_000;

    // Resume playing for 10s
    state = transitionPlayerMachine(state, { type: 'PLAYING', sessionId: 1 });
    tracker.onStateChange(state);
    clock += 10_000;

    // Pause for 60s -> must add 0 ms
    state = transitionPlayerMachine(state, { type: 'PAUSE', sessionId: 1 });
    const commitAtPause = tracker.onStateChange(state);
    clock += 60_000;

    assert.ok(commitAtPause);
    assert.equal(commitAtPause.totalListenedMs, 20_000);
    assert.equal(commitAtPause.deltaListenedMs, 10_000);
    assert.equal(commitAtPause.countedPlay, false);
    assert.equal(tracker.flush(true), null);
  });

  it('applies the 50% play rule once per playthrough across multiple pause/resume cycles', () => {
    let clock = 3_000_000;
    const tracker = new ListeningTracker({ now: () => clock, idGenerator: () => 'session-3' });

    let state = transitionPlayerMachine(createInitialMachineState(), {
      type: 'LOAD_TRACK',
      track: FOUR_MINUTE_TRACK,
      sessionId: 1,
    });
    tracker.startSession(FOUR_MINUTE_TRACK, state);
    state = transitionPlayerMachine(state, { type: 'PLAYING', sessionId: 1 });
    tracker.onStateChange(state);

    // First 60s -> below 50% (120s)
    clock += 60_000;
    state = transitionPlayerMachine(state, { type: 'PAUSE', sessionId: 1 });
    const first = tracker.onStateChange(state);
    assert.equal(first?.totalListenedMs, 60_000);
    assert.equal(first?.countedPlay, false);

    // Resume for 65s -> total 125s >= 120s -> countedPlay flips true!
    state = transitionPlayerMachine(state, { type: 'RESUME', sessionId: 1 });
    tracker.onStateChange(state);
    clock += 65_000;
    state = transitionPlayerMachine(state, { type: 'PAUSE', sessionId: 1 });
    const second = tracker.onStateChange(state);
    assert.equal(second?.totalListenedMs, 125_000);
    assert.equal(second?.deltaListenedMs, 65_000);
    assert.equal(second?.countedPlay, true);

    // Resume for 20s -> same playSessionId, total 145s, countedPlay stays true (idempotent)
    state = transitionPlayerMachine(state, { type: 'RESUME', sessionId: 1 });
    tracker.onStateChange(state);
    clock += 20_000;
    state = transitionPlayerMachine(state, { type: 'ENDED', sessionId: 1 });
    const third = tracker.onStateChange(state);
    assert.equal(third?.playSessionId, 'session-3');
    assert.equal(third?.totalListenedMs, 145_000);
    assert.equal(third?.countedPlay, true);
  });
});
