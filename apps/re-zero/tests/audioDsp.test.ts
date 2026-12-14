import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AUDIOPHILE_EQ_PRESETS,
  EQ_BAND_COUNT,
  EQ_GAIN_MAX,
  EQ_GAIN_MIN,
  resolveEqPresetAlias,
} from '@kaijin-re-zero/shared';
import {
  bandGainToDb,
  buildEqualPowerCurves,
  clampPitchSemitones,
  clampSpeed,
  computeEqualPowerGains,
  computeEqHeadroomDb,
  computeLoudnessGain,
  generateRoomImpulseResponse,
  semitonesToSpeed,
  speedToSemitones,
  volumeToDecibels,
  volumeToPerceptualGain,
} from '../src/lib/audioDsp.ts';

describe('audioDsp', () => {
  describe('computeEqualPowerGains & buildEqualPowerCurves', () => {
    it('satisfies out^2 + in^2 === 1 across [0, 1] and clamps out-of-range inputs', () => {
      const start = computeEqualPowerGains(0);
      assert.ok(Math.abs(start.outGain - 1) < 1e-12);
      assert.ok(Math.abs(start.inGain - 0) < 1e-12);

      const mid = computeEqualPowerGains(0.5);
      assert.ok(Math.abs(mid.outGain - Math.SQRT1_2) < 1e-12);
      assert.ok(Math.abs(mid.inGain - Math.SQRT1_2) < 1e-12);

      const end = computeEqualPowerGains(1);
      assert.ok(Math.abs(end.outGain - 0) < 1e-12);
      assert.ok(Math.abs(end.inGain - 1) < 1e-12);

      for (let i = 0; i <= 100; i++) {
        const t = i / 100;
        const { outGain, inGain } = computeEqualPowerGains(t);
        const powerSum = outGain * outGain + inGain * inGain;
        assert.ok(
          Math.abs(powerSum - 1) < 1e-12,
          `Expected out^2 + in^2 === 1 at t=${t}, got ${powerSum}`,
        );
      }

      const below = computeEqualPowerGains(-0.5);
      assert.equal(below.outGain, 1);
      assert.equal(below.inGain, 0);

      const above = computeEqualPowerGains(2.5);
      assert.ok(Math.abs(above.outGain) < 1e-12);
      assert.equal(above.inGain, 1);
    });

    it('builds Float32Array equal-power curves preserving constant power at every sample', () => {
      const { outCurve, inCurve } = buildEqualPowerCurves(64);
      assert.equal(outCurve.length, 64);
      assert.equal(inCurve.length, 64);
      assert.ok(Math.abs(outCurve[0] - 1) < 1e-6);
      assert.ok(Math.abs(inCurve[0] - 0) < 1e-6);
      assert.ok(Math.abs(outCurve[63] - 0) < 1e-6);
      assert.ok(Math.abs(inCurve[63] - 1) < 1e-6);

      for (let i = 0; i < outCurve.length; i++) {
        const powerSum = outCurve[i] * outCurve[i] + inCurve[i] * inCurve[i];
        assert.ok(
          Math.abs(powerSum - 1) < 1e-5,
          `Float32 curve invariant failed at index ${i}: ${powerSum}`,
        );
      }
    });
  });

  describe('bandGainToDb & computeEqHeadroomDb', () => {
    it('maps positive EQ gains to +12 dB scale and negative gains to -24 dB scale', () => {
      assert.equal(bandGainToDb(0), 0);
      assert.equal(bandGainToDb(0.5), 6);
      assert.equal(bandGainToDb(1.0), 12);
      assert.equal(bandGainToDb(-0.25), -6);
    });

    it('computes automatic pre-amp headroom attenuation capped at -12 dB', () => {
      const flat = computeEqHeadroomDb([
        { band: 0, gain: 0 },
        { band: 1, gain: -0.25 },
      ]);
      assert.equal(flat.preAmpDb, 0);
      assert.equal(flat.preAmpLinear, 1);

      const boosted = computeEqHeadroomDb([
        { band: 0, gain: 0.5 }, // +6 dB
        { band: 1, gain: 0.25 }, // +3 dB
        { band: 2, gain: -0.2 },
      ]);
      assert.equal(boosted.preAmpDb, -6);
      assert.ok(Math.abs(boosted.preAmpLinear - 10 ** (-6 / 20)) < 1e-12);

      const capped = computeEqHeadroomDb([{ band: 0, gain: 1.5 }]); // +18 dB -> cap at -12 dB
      assert.equal(capped.preAmpDb, -12);
      assert.ok(Math.abs(capped.preAmpLinear - 10 ** (-12 / 20)) < 1e-12);
    });
  });

  describe('computeLoudnessGain', () => {
    it('returns unity gain when disabled', () => {
      const res = computeLoudnessGain(5, false, 'quiet');
      assert.deepEqual(res, { gainDb: 0, gainLinear: 1 });
    });

    it('normalizes relative to -14 LUFS for quiet (-18), normal (-14), and loud (-11) modes', () => {
      const normalFlat = computeLoudnessGain(0, true, 'normal');
      assert.equal(normalFlat.gainDb, 0);
      assert.equal(normalFlat.gainLinear, 1);

      const normalHot = computeLoudnessGain(4, true, 'normal');
      assert.equal(normalHot.gainDb, -4);
      assert.ok(Math.abs(normalHot.gainLinear - 10 ** (-4 / 20)) < 1e-12);

      const quietNull = computeLoudnessGain(null, true, 'quiet');
      assert.equal(quietNull.gainDb, -4);
      assert.ok(Math.abs(quietNull.gainLinear - 10 ** (-4 / 20)) < 1e-12);

      const loudUndef = computeLoudnessGain(undefined, true, 'loud');
      assert.equal(loudUndef.gainDb, 3);
      assert.ok(Math.abs(loudUndef.gainLinear - 10 ** (3 / 20)) < 1e-12);
    });

    it('clamps loudness correction strictly within [-12, +6] dB', () => {
      const tooLoud = computeLoudnessGain(18, true, 'quiet'); // (-18+14) - 18 = -22 -> -12
      assert.equal(tooLoud.gainDb, -12);
      assert.ok(Math.abs(tooLoud.gainLinear - 10 ** (-12 / 20)) < 1e-12);

      const tooQuiet = computeLoudnessGain(-12, true, 'loud'); // (-11+14) - (-12) = +15 -> +6
      assert.equal(tooQuiet.gainDb, 6);
      assert.ok(Math.abs(tooQuiet.gainLinear - 10 ** (6 / 20)) < 1e-12);
    });
  });

  describe('Speed, Pitch & Synthetic Room Reverb DSP', () => {
    it('maps speed and semitones consistently across vinyl link range', () => {
      assert.equal(speedToSemitones(1.0), 0);
      assert.equal(speedToSemitones(2.0), 12);
      assert.equal(speedToSemitones(0.5), -12);
      assert.ok(Math.abs(semitonesToSpeed(12) - 2.0) < 1e-6);
      assert.ok(Math.abs(semitonesToSpeed(-12) - 0.5) < 1e-6);
      assert.ok(Math.abs(semitonesToSpeed(0) - 1.0) < 1e-6);
      assert.equal(clampSpeed(3.5), 2.0);
      assert.equal(clampSpeed(0.1), 0.5);
      assert.equal(clampPitchSemitones(20), 12);
      assert.equal(clampPitchSemitones(-20), -12);
    });

    it('generates a decaying, decorrelated stereo room impulse response for ConvolverNode', () => {
      const ir = generateRoomImpulseResponse(48000, 1.5, 2.6);
      assert.equal(ir.sampleRate, 48000);
      assert.equal(ir.length, 72000);
      assert.equal(ir.left.length, 72000);
      assert.equal(ir.right.length, 72000);

      // Early pre-delay (~12ms = 576 samples) should be silent
      assert.equal(ir.left[0], 0);
      assert.equal(ir.right[0], 0);

      // Early body should have higher RMS than tail end
      let earlyEnergy = 0;
      let tailEnergy = 0;
      for (let i = 1000; i < 6000; i++) earlyEnergy += ir.left[i] * ir.left[i];
      for (let i = 65000; i < 70000; i++) tailEnergy += ir.left[i] * ir.left[i];
      assert.ok(earlyEnergy > tailEnergy * 50, 'Expected exponential decay in reverb tail');

      // Stereo channels must be decorrelated (not identical)
      let diff = 0;
      for (let i = 1000; i < 4000; i++) diff += Math.abs(ir.left[i] - ir.right[i]);
      assert.ok(diff > 10, 'Expected stereo-decorrelated L/R impulse channels');
    });
  });

  describe('Perceptual Volume Curve & 16 Audiophile EQ Presets', () => {
    it('maps volume [0..150] monotonically along a perceptual curve', () => {
      assert.equal(volumeToPerceptualGain(0), 0);
      assert.equal(volumeToDecibels(0), -Infinity);
      assert.equal(volumeToPerceptualGain(50), 0.25);
      assert.equal(volumeToPerceptualGain(100), 1);
      assert.equal(volumeToDecibels(100), 0);
      assert.ok(Math.abs(volumeToPerceptualGain(150) - 1.585) < 1e-6);

      let prev = -1;
      for (let v = 0; v <= 150; v += 5) {
        const g = volumeToPerceptualGain(v);
        assert.ok(g > prev, `Expected strictly increasing gain at volume=${v}`);
        prev = g;
      }
    });

    it('provides 16 documented audiophile presets with 15 valid bands each and legacy aliases', () => {
      assert.equal(AUDIOPHILE_EQ_PRESETS.length, 16);
      for (const preset of AUDIOPHILE_EQ_PRESETS) {
        assert.equal(preset.bands.length, EQ_BAND_COUNT);
        assert.ok(preset.rationale.trim().length > 15);
        for (const b of preset.bands) {
          assert.ok(b.gain >= EQ_GAIN_MIN && b.gain <= EQ_GAIN_MAX);
        }
      }
      assert.equal(resolveEqPresetAlias('bass'), 'bass-boost');
      assert.equal(resolveEqPresetAlias('treble'), 'treble-detail');
      assert.equal(resolveEqPresetAlias('vocal'), 'vocal-clarity');
    });
  });
});
