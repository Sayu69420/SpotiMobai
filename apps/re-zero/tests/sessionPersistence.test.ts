import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFlatEqBands, type PlaybackSession, type Track } from '@kaijin-re-zero/shared';
import {
  createInitialMachineState,
  transitionPlayerMachine,
} from '../src/lib/playerStateMachine.js';
import {
  SessionPersistenceController,
  fingerprintSession,
} from '../src/lib/sessionPersistence.js';

const TRACK: Track = {
  encoded: 'enc-1',
  identifier: 'track-1',
  title: 'Midnight City',
  author: 'M83',
  durationMs: 243_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://example.com/midnight',
  artworkUrl: null,
  source: 'youtube',
  localPath: null,
};

function makeSession(overrides: Partial<PlaybackSession> = {}): PlaybackSession {
  return {
    currentTrack: TRACK,
    positionMs: 42_000,
    upcoming: [],
    previous: [],
    loop: 'off',
    autoplay: true,
    volume: 80,
    eqPreset: 'flat',
    eqBands: createFlatEqBands(),
    activeFilters: [],
    speedFx: {
      speed: 1,
      pitchSemitones: 0,
      linkSpeedToPitch: false,
      keepAcrossTracks: true,
      reverbEnabled: false,
    },
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('SessionPersistenceController', () => {
  it('throttles periodic saves to periodicIntervalMs and skips unchanged snapshots', () => {
    let clock = 10_000;
    const saved: PlaybackSession[] = [];
    const ctrl = new SessionPersistenceController({
      periodicIntervalMs: 5_000,
      discreteDebounceMs: 50,
      now: () => clock,
      onSave: (s) => {
        saved.push(s);
      },
    });

    // First periodic write succeeds
    assert.equal(ctrl.notifyPeriodic(makeSession({ positionMs: 10_000 })), true);
    assert.equal(saved.length, 1);

    // 2s later -> throttled
    clock += 2_000;
    assert.equal(ctrl.notifyPeriodic(makeSession({ positionMs: 12_000 })), false);
    assert.equal(saved.length, 1);

    // 5s after first save, but same 1s position bucket -> dirty check skips write
    clock += 3_000;
    assert.equal(ctrl.notifyPeriodic(makeSession({ positionMs: 10_400 })), false);
    assert.equal(saved.length, 1);

    // 5s after first save with new position -> writes
    assert.equal(ctrl.notifyPeriodic(makeSession({ positionMs: 15_000 })), true);
    assert.equal(saved.length, 2);

    ctrl.destroy();
  });

  it('debounces rapid discrete changes and flushes immediately via beacon on close', async () => {
    const saved: PlaybackSession[] = [];
    const beacons: PlaybackSession[] = [];
    const ctrl = new SessionPersistenceController({
      periodicIntervalMs: 5_000,
      discreteDebounceMs: 40,
      onSave: (s) => {
        saved.push(s);
      },
      onBeaconSave: (s) => {
        beacons.push(s);
        return true;
      },
    });

    ctrl.notifyDiscrete(makeSession({ volume: 70 }));
    ctrl.notifyDiscrete(makeSession({ volume: 75 }));
    ctrl.notifyDiscrete(makeSession({ volume: 85 }));
    assert.equal(saved.length, 0);

    await new Promise((r) => setTimeout(r, 70));
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.volume, 85);

    // Immediate close flush uses beacon
    assert.equal(ctrl.flushOnClose(makeSession({ volume: 85, positionMs: 91_250 })), true);
    assert.equal(beacons.length, 1);
    assert.equal(beacons[0]?.positionMs, 91_250);

    ctrl.destroy();
  });

  it('restores session into paused state at exact saved timestamp (never auto-playing)', () => {
    const saved = makeSession({ positionMs: 83_450 });
    const restored = transitionPlayerMachine(createInitialMachineState(), {
      type: 'LOAD_PAUSED_AT',
      track: saved.currentTrack!,
      positionMs: saved.positionMs,
      sessionId: 1,
    });
    assert.equal(restored.status, 'paused');
    assert.equal(restored.positionMs, 83_450);
    assert.equal(restored.isBuffering, false);

    // Fingerprint ignores updatedAt changes
    const fp1 = fingerprintSession(makeSession({ updatedAt: '2026-01-01T00:00:00Z' }));
    const fp2 = fingerprintSession(makeSession({ updatedAt: '2026-12-31T23:59:59Z' }));
    assert.equal(fp1, fp2);
  });
});
