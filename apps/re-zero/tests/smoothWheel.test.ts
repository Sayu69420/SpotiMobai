import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  mapWheelInputDelta,
  snapToStep,
  stepSpringWheel,
} from '../src/lib/smoothWheel.js';

describe('smoothWheel', () => {
  it('maps scrolling right (deltaX > 0) and wheel down (deltaY > 0) to positive increase, left/up to decrease', () => {
    assert.ok(mapWheelInputDelta(40, 0, 0) > 0);
    assert.ok(mapWheelInputDelta(-40, 0, 0) < 0);
    assert.ok(mapWheelInputDelta(0, 100, 0) > 0);
    assert.ok(mapWheelInputDelta(0, -100, 0) < 0);
    // Line mode scales by 16
    assert.equal(mapWheelInputDelta(0, 3, 1), 48);
  });

  it('converges smoothly at both 60 FPS and 120 FPS without NaN or bound escape', () => {
    for (const dt of [16.67, 8.33]) {
      let val = 1.0;
      let vel = 0;
      let settled = false;
      let frames = 0;
      while (!settled && frames < 240) {
        const res = stepSpringWheel(val, 1.35, vel, dt, { min: 0.5, max: 2.0 });
        assert.ok(Number.isFinite(res.value) && res.value >= 0.5 && res.value <= 2.0);
        val = res.value;
        vel = res.velocity;
        settled = res.settled;
        frames += 1;
      }
      assert.equal(settled, true);
      assert.equal(val, 1.35);
      assert.ok(frames > 4 && frames < 180);
    }
  });

  it('snaps cleanly to step intervals with magnetic detent near default value', () => {
    assert.equal(snapToStep(1.24, 0.5, 2.0, 0.05, 1.0), 1.25);
    assert.equal(snapToStep(1.01, 0.5, 2.0, 0.05, 1.0), 1.0);
    assert.equal(snapToStep(9.9, 0.5, 2.0, 0.05, 1.0), 2.0);
    assert.equal(snapToStep(-5, 0.5, 2.0, 0.05, 1.0), 0.5);
  });
});
