import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  resolveCustomBackgroundMediaKind,
  shouldFreezeLiveBackground,
  type LiveBackgroundFreezeInput,
} from '../src/lib/liveBackground.js';

const ACTIVE_BASE: LiveBackgroundFreezeInput = {
  windowVisible: true,
  windowFocused: true,
  isLowPowerMode: false,
  performanceMode: false,
  efficiencyActive: false,
  fullscreenGame: false,
  prefersReducedMotion: false,
  pauseWhenUnfocused: true,
};

describe('liveBackground helpers', () => {
  it('infers mediaKind safely from explicit field or legacy file extension', () => {
    assert.equal(resolveCustomBackgroundMediaKind({ mediaKind: 'video', imageFileName: 'bg-1.webp' }), 'video');
    assert.equal(resolveCustomBackgroundMediaKind({ mediaKind: 'gif', imageFileName: 'bg-1.webp' }), 'gif');
    assert.equal(resolveCustomBackgroundMediaKind({ mediaKind: 'image', imageFileName: 'bg-1.mp4' }), 'video');
    assert.equal(resolveCustomBackgroundMediaKind({ mediaKind: 'image', imageFileName: 'bg-1.GIF' }), 'gif');
    assert.equal(resolveCustomBackgroundMediaKind({ mediaKind: 'image', imageFileName: 'bg-1.webp' }), 'image');
    assert.equal(resolveCustomBackgroundMediaKind({ mediaKind: 'image', imageFileName: null }), 'image');
  });

  it('plays only when visible, focused, and not power-constrained', () => {
    assert.equal(shouldFreezeLiveBackground(ACTIVE_BASE), false);
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, windowVisible: false }), true);
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, performanceMode: true }), true);
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, efficiencyActive: true }), true);
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, fullscreenGame: true }), true);
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, prefersReducedMotion: true }), true);
  });

  it('respects pauseWhenUnfocused toggle on blur or low-power mode', () => {
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, windowFocused: false, pauseWhenUnfocused: true }), true);
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, windowFocused: false, pauseWhenUnfocused: false }), false);
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, isLowPowerMode: true, pauseWhenUnfocused: true }), true);
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, isLowPowerMode: true, pauseWhenUnfocused: false }), false);
    // Hidden always freezes even when pauseWhenUnfocused is false
    assert.equal(shouldFreezeLiveBackground({ ...ACTIVE_BASE, windowVisible: false, pauseWhenUnfocused: false }), true);
  });
});
