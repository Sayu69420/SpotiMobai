import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  planTrackQueueInsertion,
  resolveQuickJumpEnterIntent,
} from '../src/lib/quickJumpHelpers.js';

describe('Quick Jump keyboard & non-interrupting queue helpers', () => {
  it('maps Enter, Shift+Enter, and Alt+Enter accurately for Track rows', () => {
    assert.equal(
      resolveQuickJumpEnterIntent({
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isTrack: true,
      }),
      'play-now',
    );
    assert.equal(
      resolveQuickJumpEnterIntent({
        shiftKey: true,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isTrack: true,
      }),
      'queue-end',
    );
    assert.equal(
      resolveQuickJumpEnterIntent({
        shiftKey: false,
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        isTrack: true,
      }),
      'play-next',
    );
  });

  it('falls back to play-now for non-track rows or combined/ctrl/meta modifiers', () => {
    assert.equal(
      resolveQuickJumpEnterIntent({
        shiftKey: true,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isTrack: false,
      }),
      'play-now',
    );
    assert.equal(
      resolveQuickJumpEnterIntent({
        shiftKey: true,
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        isTrack: true,
      }),
      'play-now',
    );
    assert.equal(
      resolveQuickJumpEnterIntent({
        shiftKey: true,
        altKey: false,
        ctrlKey: true,
        metaKey: false,
        isTrack: true,
      }),
      'play-now',
    );
  });

  it('inserts Play Next and Add to Queue without interrupting current track or resetting queue', () => {
    const existing = ['track-2', 'track-3'];

    const nextPlan = planTrackQueueInsertion('track-1', existing, 'track-new', 'next');
    assert.equal(nextPlan.interruptsPlayback, false);
    assert.equal(nextPlan.current, 'track-1');
    assert.deepEqual(nextPlan.upcoming, ['track-new', 'track-2', 'track-3']);

    const endPlan = planTrackQueueInsertion('track-1', existing, 'track-new', 'end');
    assert.equal(endPlan.interruptsPlayback, false);
    assert.equal(endPlan.current, 'track-1');
    assert.deepEqual(endPlan.upcoming, ['track-2', 'track-3', 'track-new']);

    // Playing from idle starts immediately while preserving any existing upcoming tracks
    const idlePlan = planTrackQueueInsertion(null, existing, 'track-new', 'end');
    assert.equal(idlePlan.interruptsPlayback, true);
    assert.equal(idlePlan.current, 'track-new');
    assert.deepEqual(idlePlan.upcoming, ['track-2', 'track-3']);
  });
});
