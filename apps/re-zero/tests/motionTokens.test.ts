import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LIQUID_EASE,
  LIQUID_SPRING_CONFIGS,
  getLiquidMorphConfig,
} from '../src/lib/motionTokens.js';

describe('motionTokens (Liquid Morph)', () => {
  it('returns GPU-composited scale/blur/opacity presets for subtle, standard, and expressive intensities', () => {
    const subtle = getLiquidMorphConfig({ intensity: 'subtle' });
    const standard = getLiquidMorphConfig({ intensity: 'standard' });
    const expressive = getLiquidMorphConfig({ intensity: 'expressive' });

    assert.equal(subtle.reduced, false);
    assert.equal(standard.reduced, false);
    assert.equal(expressive.reduced, false);

    assert.deepEqual(standard.transition.ease, LIQUID_EASE);
    assert.deepEqual(standard.spring, LIQUID_SPRING_CONFIGS.standard);
    assert.equal(standard.animate.opacity, 1);
    assert.equal(standard.animate.scale, 1);
    assert.equal(standard.animate.filter, 'blur(0px)');

    // Expressive has more scale travel than subtle
    assert.ok((expressive.initial.scale ?? 1) < (subtle.initial.scale ?? 1));
  });

  it('degrades to an opacity-only fade when reducedMotion is enabled', () => {
    const reduced = getLiquidMorphConfig({ intensity: 'expressive', reducedMotion: true });
    assert.equal(reduced.reduced, true);
    assert.deepEqual(reduced.initial, { opacity: 0 });
    assert.deepEqual(reduced.animate, { opacity: 1 });
    assert.deepEqual(reduced.exit, { opacity: 0 });
    assert.equal(reduced.transition.duration, 0.12);
  });
});
