export const DEFAULT_BRIDGE_HOST = '127.0.0.1' as const;
export const DEFAULT_BRIDGE_PORT = 4789 as const;
export const DEFAULT_BRIDGE_URL = `http://${DEFAULT_BRIDGE_HOST}:${DEFAULT_BRIDGE_PORT}` as const;

export const DEFAULT_VOLUME = 80 as const;
export const MIN_VOLUME = 0 as const;
export const MAX_VOLUME = 150 as const;

export const LOCAL_AUDIO_EXTS = ['.mp3', '.flac', '.wav', '.ogg'] as const;
export type LocalAudioExtension = (typeof LOCAL_AUDIO_EXTS)[number];

export const LOCAL_AUDIO_FORMATS = ['mp3', 'flac', 'wav', 'ogg'] as const;
export type LocalAudioFormat = (typeof LOCAL_AUDIO_FORMATS)[number];

export const EQ_BAND_COUNT = 15 as const;
export const EQ_GAIN_MIN = -0.25 as const;
export const EQ_GAIN_MAX = 1.0 as const;

export const EQ_BAND_FREQUENCIES = [
  25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000,
] as const;

export const AUDIO_FILTER_PRESETS = [
  'nightcore',
  'slowed',
  '8d',
  'karaoke',
  'vaporwave',
] as const;

export const BUILTIN_EQ_PRESET_NAMES = [
  'flat',
  'harman-target',
  'studio-monitor',
  'warm-analog',
  'v-shape',
  'vocal-clarity',
  'bass-boost',
  'treble-detail',
  'late-night',
  'acoustic',
  'classical',
  'jazz',
  'electronic',
  'rock',
  'hip-hop',
  'podcast',
] as const;

export type BuiltinEqPresetName = (typeof BUILTIN_EQ_PRESET_NAMES)[number];

export type EqPresetCategory = 'reference' | 'tone' | 'genre';

export interface EqBandValue {
  band: number;
  gain: number;
}

export interface AudiophileEqPresetMeta {
  id: BuiltinEqPresetName;
  label: string;
  category: EqPresetCategory;
  description: string;
  rationale: string;
  bands: readonly EqBandValue[];
}

export const EQ_PRESET_CATEGORIES: ReadonlyArray<{
  id: EqPresetCategory;
  label: string;
  description: string;
}> = [
  {
    id: 'reference',
    label: 'Reference & Target',
    description: 'Calibrated mastering & headphone target curves',
  },
  {
    id: 'tone',
    label: 'Tone Shaping',
    description: 'Focused tonal balance & low-volume loudness curves',
  },
  {
    id: 'genre',
    label: 'Genre Tuning',
    description: 'Engineering curves tailored to instrumentation',
  },
];

export const EQ_PRESET_LEGACY_ALIASES: Readonly<Record<string, BuiltinEqPresetName>> = {
  bass: 'bass-boost',
  treble: 'treble-detail',
  vocal: 'vocal-clarity',
};

/**
 * Helper converting intuitive decibel targets ([-6 dB, +12 dB]) into the normalized
 * Lavalink/Web Audio EQ scale (positive gain * 12 = +dB, negative gain * 24 = -dB).
 */
function dbToNormalizedGain(db: number): number {
  const clampedDb = Math.max(-6, Math.min(12, db));
  const raw = clampedDb >= 0 ? clampedDb / 12 : clampedDb / 24;
  return Math.round(raw * 1000) / 1000;
}

function makeEqBandsFromDb(dbValues: readonly number[]): EqBandValue[] {
  return dbValues.map((db, band) => ({ band, gain: dbToNormalizedGain(db) }));
}

/**
 * 16 Professional Audiophile & Engineering EQ Presets
 * Bands (Hz): 25, 40, 63, 100, 160, 250, 400, 630, 1k, 1.6k, 2.5k, 4k, 6.3k, 10k, 16k
 */
export const AUDIOPHILE_EQ_PRESETS: readonly AudiophileEqPresetMeta[] = [
  // --- Reference & Target ---
  {
    id: 'flat',
    label: 'Flat / Reference',
    category: 'reference',
    description: 'Uncolored unity response across all 15 bands.',
    rationale: '0 dB reference baseline preserving the original mastering balance.',
    bands: makeEqBandsFromDb([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  },
  {
    id: 'harman-target',
    label: 'Harman Target',
    category: 'reference',
    description: 'Research-backed natural bass shelf with articulate upper mids.',
    rationale:
      'Derived from Sean Olive / Harman OE 2019 preference curve: +4 dB sub-bass shelf below 100 Hz, neutral mids, +2.5 dB pinna gain at 2.5–4 kHz, gentle 16 kHz roll-off.',
    bands: makeEqBandsFromDb([3.5, 4.5, 4.0, 2.5, 0.5, 0, 0, 0, 0.5, 1.5, 2.5, 2.5, 1.5, 0.5, -1.0]),
  },
  {
    id: 'studio-monitor',
    label: 'Studio Monitor',
    category: 'reference',
    description: 'Tight sub-bass control with analytical midrange detail.',
    rationale:
      'Nearfield control-room voicing: gentle sub-30 Hz rumble control, flat 100 Hz–1.6 kHz core, subtle +1.2 dB presence lift at 2.5–6.3 kHz for transient clarity.',
    bands: makeEqBandsFromDb([-1.0, 0, 0.5, 0.5, 0, 0, 0, 0, 0, 0.5, 1.2, 1.2, 1.0, 0.5, 0]),
  },
  {
    id: 'warm-analog',
    label: 'Warm / Analog',
    category: 'reference',
    description: 'Rich low-mid body with silky tape-style treble roll-off.',
    rationale:
      'Models classic analog console/tape warmth: +2 dB body at 100–250 Hz, neutral vocals, progressive high-frequency roll-off from 6.3 kHz to 16 kHz to eliminate listening fatigue.',
    bands: makeEqBandsFromDb([1.0, 1.5, 2.0, 2.2, 2.0, 1.5, 0.5, 0, 0, -0.5, -1.0, -1.2, -1.5, -2.2, -3.0]),
  },

  // --- Tone Shaping ---
  {
    id: 'v-shape',
    label: 'V-Shape',
    category: 'tone',
    description: 'Energetic deep bass and sparkling highs with relaxed mids.',
    rationale:
      'Classic hi-fi smile curve: +4.5 dB low end (40–100 Hz), -2 dB midrange scoop (400 Hz–1.6 kHz) for perceived depth, +3.5–4 dB crisp upper treble (6.3–16 kHz).',
    bands: makeEqBandsFromDb([3.5, 4.5, 4.5, 3.0, 1.0, -0.5, -1.5, -2.0, -2.0, -1.0, 0.5, 2.0, 3.5, 4.0, 3.5]),
  },
  {
    id: 'vocal-clarity',
    label: 'Vocal Clarity',
    category: 'tone',
    description: 'Forward, intelligible vocals without harsh sibilance.',
    rationale:
      'Trims sub-bass rumble and 250 Hz mud while lifting the 1–4 kHz vocal formant/presence band (+3.2 dB) and gently controlling 6.3–10 kHz sibilance.',
    bands: makeEqBandsFromDb([-2.5, -2.0, -1.0, -0.5, -0.5, -1.0, 0.5, 1.5, 2.5, 3.2, 3.2, 2.5, -0.5, -0.5, 0]),
  },
  {
    id: 'bass-boost',
    label: 'Bass Boost (Clean)',
    category: 'tone',
    description: 'Deep, tight sub-bass lift without muddy midrange bleed.',
    rationale:
      'Focused +5.5 dB sub/mid-bass shelf (25–100 Hz) paired with a surgical -1.2 dB cut at 250–400 Hz to prevent bass masking of vocals and guitars.',
    bands: makeEqBandsFromDb([5.0, 5.5, 5.0, 3.5, 1.0, -1.0, -1.2, -0.5, 0, 0, 0.5, 0.8, 0.8, 0.5, 0]),
  },
  {
    id: 'treble-detail',
    label: 'Treble Detail',
    category: 'tone',
    description: 'Airy harmonics and micro-detail without upper-mid glare.',
    rationale:
      'Smooth high-frequency shelf starting above 2.5 kHz (+1.5 to +4 dB across 4–16 kHz) to open soundstage air while keeping 1–2.5 kHz fatigue-free.',
    bands: makeEqBandsFromDb([0, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 1.2, 2.2, 3.2, 3.8, 4.0]),
  },
  {
    id: 'late-night',
    label: 'Late Night',
    category: 'tone',
    description: 'Low-volume loudness compensation for quiet listening.',
    rationale:
      'Based on ISO 226 / Fletcher-Munson equal-loudness contours at low SPL (~50 phon): boosts bass (+4 dB) and upper air (+2.5 dB) where human hearing sensitivity drops at quiet volumes.',
    bands: makeEqBandsFromDb([3.5, 4.2, 4.0, 2.8, 1.2, 0, -0.5, -1.0, -1.2, -0.8, 0, 1.0, 2.0, 2.5, 2.2]),
  },

  // --- Genre Tuning ---
  {
    id: 'acoustic',
    label: 'Acoustic',
    category: 'genre',
    description: 'Natural wood body and crisp acoustic string articulation.',
    rationale:
      'Enhances guitar/piano body warmth (+1.8 dB at 100–250 Hz), keeps mids organic, and lifts pluck/fretboard sheen (+2.2 dB at 2.5–10 kHz).',
    bands: makeEqBandsFromDb([0, 0.5, 1.2, 1.8, 1.8, 1.2, 0.5, 0, 0.5, 1.0, 1.8, 2.2, 2.2, 1.8, 1.0]),
  },
  {
    id: 'classical',
    label: 'Classical',
    category: 'genre',
    description: 'Wide concert-hall balance with natural orchestral air.',
    rationale:
      'Preserves full dynamic linearity in the midrange while supporting double-bass/timpani foundation (+1.5 dB) and string/brass hall air (+2 dB at 6.3–16 kHz).',
    bands: makeEqBandsFromDb([1.5, 1.8, 1.5, 1.0, 0.5, 0, 0, 0, 0, 0.5, 1.0, 1.2, 1.8, 2.2, 2.0]),
  },
  {
    id: 'jazz',
    label: 'Jazz',
    category: 'genre',
    description: 'Warm upright bass, smooth brass mids, and silky cymbals.',
    rationale:
      'Highlights acoustic upright bass (+2.5 dB 63–160 Hz), horn warmth (+1.5 dB 1–2.5 kHz), and delicate ride cymbal shimmer (+1.8 dB 6.3–10 kHz).',
    bands: makeEqBandsFromDb([1.0, 2.0, 2.5, 2.5, 1.8, 0.8, 0, 0.5, 1.2, 1.5, 1.5, 1.0, 1.8, 1.8, 1.0]),
  },
  {
    id: 'electronic',
    label: 'Electronic',
    category: 'genre',
    description: 'Deep sub-bass extension, punchy kicks, and crisp synth leads.',
    rationale:
      'Extends sub-bass (+5 dB 25–63 Hz) and kick punch (+3 dB 100 Hz), clears 250–400 Hz haze (-1 dB), and sharpens synth/hi-hat transients (+3 dB 4–16 kHz).',
    bands: makeEqBandsFromDb([4.8, 5.2, 4.5, 3.0, 0.5, -1.0, -0.8, 0, 0.8, 1.5, 2.0, 2.8, 3.2, 3.2, 2.8]),
  },
  {
    id: 'rock',
    label: 'Rock',
    category: 'genre',
    description: 'Punchy drums, energetic guitar bite, and controlled boxiness.',
    rationale:
      'Adds kick/bass-guitar weight (+3 dB 63–160 Hz), trims 400 Hz boxiness (-1.5 dB), and brings forward electric guitar crunch and snare crack (+2.8 dB 2.5–4 kHz).',
    bands: makeEqBandsFromDb([2.0, 2.8, 3.2, 2.8, 1.5, -0.5, -1.5, -0.8, 0.5, 1.5, 2.8, 2.8, 2.0, 1.5, 1.0]),
  },
  {
    id: 'hip-hop',
    label: 'Hip-Hop',
    category: 'genre',
    description: 'Authoritative 808 sub-bass with crisp vocal cut-through.',
    rationale:
      'Delivers heavy 808 sub extension (+5.5 dB 25–63 Hz) while carving 250–400 Hz (-1.2 dB) so rap vocals (+2.2 dB 1.6–4 kHz) and trap hi-hats (+2.5 dB 10–16 kHz) pop cleanly.',
    bands: makeEqBandsFromDb([5.5, 5.5, 4.8, 3.0, 0.5, -1.2, -1.0, 0, 0.8, 2.0, 2.2, 2.0, 1.5, 2.5, 2.5]),
  },
  {
    id: 'podcast',
    label: 'Podcast / Spoken Word',
    category: 'genre',
    description: 'Broadcast voice clarity with rumble and hiss reduction.',
    rationale:
      'Broadcast speech curve: -6 dB rumble high-pass (25–63 Hz), -2 dB proximity mud cut (160–250 Hz), +3.5 dB consonant intelligibility lift (1.6–4 kHz), -2 dB air hiss trim at 16 kHz.',
    bands: makeEqBandsFromDb([-6.0, -5.5, -4.5, -2.5, -2.0, -1.8, 0, 1.5, 2.5, 3.5, 3.5, 3.0, 0.5, -1.0, -2.0]),
  },
];

export const EQ_PRESETS: Readonly<Record<BuiltinEqPresetName, readonly EqBandValue[]>> =
  Object.fromEntries(AUDIOPHILE_EQ_PRESETS.map((p) => [p.id, p.bands])) as Readonly<
    Record<BuiltinEqPresetName, readonly EqBandValue[]>
  >;

export function resolveEqPresetAlias(name: string): string {
  const lower = name.trim().toLowerCase();
  return EQ_PRESET_LEGACY_ALIASES[lower] ?? lower;
}

export function createFlatEqBands(): EqBandValue[] {
  return EQ_PRESETS.flat.map((b) => ({ ...b }));
}

export function cloneEqPresetBands(name: BuiltinEqPresetName): EqBandValue[] {
  return EQ_PRESETS[name].map((b) => ({ ...b }));
}
