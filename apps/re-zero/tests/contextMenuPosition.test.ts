import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeContextMenuPosition,
  computeSubmenuSide,
} from '../src/lib/contextMenuPosition.js';

describe('contextMenuPosition', () => {
  it('opens down-right from click when there is ample viewport space', () => {
    const pos = computeContextMenuPosition(120, 140, 220, 260, 1280, 800);
    assert.deepEqual(pos, { left: 120, top: 140, originX: 'left', originY: 'top' });
  });

  it('flips origin and clamps cleanly near bottom-right viewport corner', () => {
    const pos = computeContextMenuPosition(1260, 780, 220, 260, 1280, 800, 10);
    assert.equal(pos.originX, 'right');
    assert.equal(pos.originY, 'bottom');
    assert.ok(pos.left >= 10 && pos.left + 220 <= 1270);
    assert.ok(pos.top >= 10 && pos.top + 260 <= 790);
  });

  it('clamps cleanly inside very small viewports without negative coordinates', () => {
    const pos = computeContextMenuPosition(5, 5, 220, 260, 240, 280, 10);
    assert.equal(pos.left, 10);
    assert.equal(pos.top, 10);
  });

  it('flips submenu to the left when right edge would overflow', () => {
    assert.equal(computeSubmenuSide(200, 220, 200, 1280, 10), 'right');
    assert.equal(computeSubmenuSide(1000, 220, 200, 1280, 10), 'left');
  });
});
