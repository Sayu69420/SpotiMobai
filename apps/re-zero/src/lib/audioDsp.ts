import type { EqualizerBand, LoudnessMode } from '@kaijin-re-zero/shared';

export interface EqualPowerGains {
  outGain: number;
  inGain: number;
}

export interface EqualPowerCurves {
  outCurve: Float32Array;
  inCurve: Float32Array;
}

export interface EqHeadroomResult {
  preAmpDb: number;
  preAmpLinear: number;
}

export interface LoudnessGainResult {
  gainDb: number;
  gainLinear: number;
}

const LOUDNESS_TARGET_LUFS: Record<LoudnessMode, number> = {
  quiet: -18,
  normal: -14,
  loud: -11,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Equal-power crossfade gains where outGain^2 + inGain^2 === 1 for all t in [0, 1].
 */
export function computeEqualPowerGains(t01: number): EqualPowerGains {
  const t = clamp(t01, 0, 1);
  const angle = (t * Math.PI) / 2;
  return {
    outGain: Math.cos(angle),
    inGain: Math.sin(angle),
  };
}

/**
 * Generates Float32Array equal-power gain curves suitable for AudioParam.setValueCurveAtTime.
 */
export function buildEqualPowerCurves(samples = 64): EqualPowerCurves {
  const count = Math.max(2, Math.round(Number.isFinite(samples) ? samples : 64));
  const outCurve = new Float32Array(count);
  const inCurve = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const { outGain, inGain } = computeEqualPowerGains(t);
    outCurve[i] = outGain;
    inCurve[i] = inGain;
  }

  return { outCurve, inCurve };
}

/**
 * Maps Lavalink-style EQ band gain ([-0.25, +1.0]) to decibels ([-6 dB, +12 dB]).
 */
export function bandGainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain === 0) return 0;
  return gain >= 0 ? gain * 12 : gain * 24;
}

/**
 * Computes automatic pre-amp attenuation to prevent digital clipping when EQ bands are boosted.
 */
export function computeEqHeadroomDb(bands: EqualizerBand[]): EqHeadroomResult {
  const maxBoost =
    bands.length > 0 ? Math.max(0, ...bands.map((b) => bandGainToDb(b.gain))) : 0;
  const preAmpDb = normalizeZero(maxBoost > 0 ? -Math.min(12, maxBoost) : 0);
  const preAmpLinear = 10 ** (preAmpDb / 20);
  return { preAmpDb, preAmpLinear };
}

/**
 * Computes LUFS loudness normalization gain relative to YouTube's -14 LUFS loudnessDb metadata.
 */
export function computeLoudnessGain(
  loudnessDb: number | null | undefined,
  enabled: boolean,
  mode: LoudnessMode,
): LoudnessGainResult {
  if (!enabled) {
    return { gainDb: 0, gainLinear: 1 };
  }

  const targetLufs = LOUDNESS_TARGET_LUFS[mode] ?? LOUDNESS_TARGET_LUFS.normal;
  const measuredRelativeDb =
    typeof loudnessDb === 'number' && Number.isFinite(loudnessDb) ? loudnessDb : 0;
  const deltaDb = targetLufs + 14 - measuredRelativeDb;
  const gainDb = normalizeZero(clamp(deltaDb, -12, 6));
  const gainLinear = 10 ** (gainDb / 20);

  return { gainDb, gainLinear };
}

/**
 * Converts UI volume [0..150] into a perceptual/logarithmic linear gain scalar:
 * - 0% -> 0 (true silence)
 * - 0..100% -> quadratic perceptual curve (v/100)^2 (50% = -12 dB, 100% = 0 dB unity)
 * - 100..150% -> smooth preamp boost up to +4 dB (~1.585), safely caught by the -1 dBTP limiter
 */
export function volumeToPerceptualGain(volume: number): number {
  const clamped = clamp(volume, 0, 150);
  if (clamped <= 0) return 0;
  if (clamped <= 100) {
    const norm = clamped / 100;
    return norm * norm;
  }
  const boostRatio = (clamped - 100) / 50;
  return 1 + boostRatio * 0.585;
}

/**
 * Formats linear gain from `volumeToPerceptualGain` as human-readable dB string (e.g. "-3.9 dB", "+2.0 dB").
 */
export function volumeToDecibels(volume: number): number {
  const gain = volumeToPerceptualGain(volume);
  if (gain <= 0) return -Infinity;
  return Math.round(20 * Math.log10(gain) * 10) / 10;
}

export const SPEED_MIN = 0.5;
export const SPEED_MAX = 2.0;
export const PITCH_SEMITONES_MIN = -12;
export const PITCH_SEMITONES_MAX = 12;

export function clampSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1.0;
  return Math.round(clamp(speed, SPEED_MIN, SPEED_MAX) * 100) / 100;
}

export function clampPitchSemitones(semitones: number): number {
  if (!Number.isFinite(semitones)) return 0;
  return normalizeZero(Math.round(clamp(semitones, PITCH_SEMITONES_MIN, PITCH_SEMITONES_MAX) * 10) / 10);
}

/**
 * Converts a playback speed multiplier to equivalent vinyl/tape pitch shift in semitones.
 */
export function speedToSemitones(speed: number): number {
  const safe = clamp(speed, SPEED_MIN, SPEED_MAX);
  return clampPitchSemitones(12 * Math.log2(safe));
}

/**
 * Converts a pitch shift in semitones to a frequency/speed multiplier (2^(st/12)).
 */
export function semitonesToSpeed(semitones: number): number {
  const safe = clamp(semitones, PITCH_SEMITONES_MIN, PITCH_SEMITONES_MAX);
  return clamp(2 ** (safe / 12), SPEED_MIN, SPEED_MAX);
}

export interface RoomImpulseResponse {
  left: Float32Array;
  right: Float32Array;
  length: number;
  sampleRate: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a warm, studio-quality stereo synthetic room impulse response for
 * Web Audio ConvolverNode with 12ms pre-delay, smooth attack ramp, exponential
 * decay, decorrelated stereo noise, and gentle one-pole low-pass damping.
 */
export function generateRoomImpulseResponse(
  sampleRate = 48000,
  durationSec = 2.1,
  decay = 2.6,
): RoomImpulseResponse {
  const sr = Number.isFinite(sampleRate) && sampleRate >= 8000 ? Math.round(sampleRate) : 48000;
  const dur = clamp(durationSec, 0.25, 6.0);
  const length = Math.max(128, Math.round(sr * dur));
  const left = new Float32Array(length);
  const right = new Float32Array(length);

  const preDelaySamples = Math.min(length - 1, Math.round(sr * 0.012));
  const attackSamples = Math.max(1, Math.round(sr * 0.008));
  const randL = mulberry32(0x51a7b001);
  const randR = mulberry32(0x9e3779b9);

  // One-pole low-pass coefficient (~6.5 kHz damping for smooth non-metallic tail)
  const lpAlpha = 1 - Math.exp((-2 * Math.PI * 6500) / sr);
  let prevL = 0;
  let prevR = 0;

  for (let i = preDelaySamples; i < length; i++) {
    const t = (i - preDelaySamples) / Math.max(1, length - preDelaySamples);
    const attackEnv =
      i - preDelaySamples < attackSamples ? (i - preDelaySamples) / attackSamples : 1;
    const decayEnv = Math.pow(1 - t, decay) * attackEnv;

    const rawL = (randL() * 2 - 1) * decayEnv;
    const rawR = (randR() * 2 - 1) * decayEnv;

    prevL += lpAlpha * (rawL - prevL);
    prevR += lpAlpha * (rawR - prevR);

    left[i] = prevL * 0.65;
    right[i] = prevR * 0.65;
  }

  return { left, right, length, sampleRate: sr };
}
