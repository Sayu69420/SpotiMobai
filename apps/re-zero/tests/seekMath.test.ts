import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSeekFromPointer } from '../src/lib/seekMath';

test('computeSeekFromPointer calculates mid-bar ratio, xPx, and timeMs accurately', () => {
  const res = computeSeekFromPointer(350, 100, 500, 200_000);
  assert.equal(res.xPx, 250);
  assert.equal(res.ratio, 0.5);
  assert.equal(res.timeMs, 100_000);
});

test('computeSeekFromPointer clamps left out-of-bounds pointer to 0', () => {
  const res = computeSeekFromPointer(20, 100, 500, 180_000);
  assert.equal(res.xPx, 0);
  assert.equal(res.ratio, 0);
  assert.equal(res.timeMs, 0);
});

test('computeSeekFromPointer clamps right out-of-bounds pointer to 1 and full duration', () => {
  const res = computeSeekFromPointer(900, 100, 500, 180_000);
  assert.equal(res.xPx, 500);
  assert.equal(res.ratio, 1);
  assert.equal(res.timeMs, 180_000);
});

test('computeSeekFromPointer handles dragging across fractional positions with rounding', () => {
  const res = computeSeekFromPointer(200, 100, 300, 100_000);
  assert.equal(res.xPx, 100);
  assert.ok(Math.abs(res.ratio - 1 / 3) < 1e-12);
  assert.equal(res.timeMs, 33_333);
});

test('computeSeekFromPointer safely handles zero and negative rectWidth', () => {
  assert.deepEqual(computeSeekFromPointer(150, 100, 0, 180_000), {
    ratio: 0,
    xPx: 0,
    timeMs: 0,
  });
  assert.deepEqual(computeSeekFromPointer(150, 100, -50, 180_000), {
    ratio: 0,
    xPx: 0,
    timeMs: 0,
  });
});

test('computeSeekFromPointer safely handles zero, negative, and non-finite durationMs', () => {
  const zeroDur = computeSeekFromPointer(350, 100, 500, 0);
  assert.equal(zeroDur.xPx, 250);
  assert.equal(zeroDur.ratio, 0.5);
  assert.equal(zeroDur.timeMs, 0);

  const negDur = computeSeekFromPointer(350, 100, 500, -1000);
  assert.equal(negDur.xPx, 250);
  assert.equal(negDur.ratio, 0.5);
  assert.equal(negDur.timeMs, 0);

  const nanDur = computeSeekFromPointer(350, 100, 500, Number.NaN);
  assert.equal(nanDur.xPx, 250);
  assert.equal(nanDur.ratio, 0.5);
  assert.equal(nanDur.timeMs, 0);
});

test('computeSeekFromPointer safely handles non-finite pointer or rect coordinates', () => {
  assert.deepEqual(computeSeekFromPointer(Number.NaN, 100, 500, 180_000), {
    ratio: 0,
    xPx: 0,
    timeMs: 0,
  });
  assert.deepEqual(computeSeekFromPointer(250, Number.POSITIVE_INFINITY, 500, 180_000), {
    ratio: 0,
    xPx: 0,
    timeMs: 0,
  });
});
