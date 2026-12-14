import { z } from 'zod';
import {
  AUDIO_FILTER_PRESETS,
  DEFAULT_VOLUME,
  EQ_GAIN_MAX,
  EQ_GAIN_MIN,
  MAX_VOLUME,
  MIN_VOLUME,
  createFlatEqBands,
} from '../constants.js';
import { TrackSchema } from './track.js';

export const PlaybackStatusSchema = z.enum([
  'idle',
  'loading',
  'buffering',
  'playing',
  'paused',
  'ended',
  'error',
]);
export type PlaybackStatus = z.infer<typeof PlaybackStatusSchema>;

export const LoopModeSchema = z.enum(['off', 'track', 'queue']);
export type LoopMode = z.infer<typeof LoopModeSchema>;

export const EqualizerBandSchema = z.object({
  band: z.number().int().min(0).max(14),
  gain: z.number().min(EQ_GAIN_MIN).max(EQ_GAIN_MAX),
});
export type EqualizerBand = z.infer<typeof EqualizerBandSchema>;

export const AudioFilterPresetSchema = z.enum(AUDIO_FILTER_PRESETS);
export type AudioFilterPreset = z.infer<typeof AudioFilterPresetSchema>;

export const EqPresetRecordSchema = z.object({
  name: z.string().min(1),
  isBuiltin: z.boolean(),
  bands: z.array(EqualizerBandSchema),
});
export type EqPresetRecord = z.infer<typeof EqPresetRecordSchema>;

export const TimescaleStateSchema = z.object({
  speed: z.number().min(0.5).max(2.0).default(1),
  pitch: z.number().min(0.5).max(2.0).default(1),
  rate: z.number().min(0.5).max(2.0).default(1),
});
export type TimescaleState = z.infer<typeof TimescaleStateSchema>;

export const AudioFiltersStateSchema = z.object({
  activePresets: z.array(AudioFilterPresetSchema),
  eqPreset: z.string(),
  eqBands: z.array(EqualizerBandSchema),
  timescale: TimescaleStateSchema.optional(),
});
export type AudioFiltersState = z.infer<typeof AudioFiltersStateSchema>;

export const QueueStateSchema = z.object({
  current: TrackSchema.nullable(),
  upcoming: z.array(TrackSchema),
  previous: z.array(TrackSchema),
  totalDurationMs: z.number().nonnegative(),
  stateVersion: z.number().int().nonnegative().default(0),
});
export type QueueState = z.infer<typeof QueueStateSchema>;

export const PlayerStateSchema = z.object({
  status: PlaybackStatusSchema.default('idle'),
  errorMessage: z.string().nullable().default(null),
  connected: z.boolean(),
  playing: z.boolean(),
  paused: z.boolean(),
  buffering: z.boolean().default(false),
  positionMs: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  timestamp: z.number(),
  volume: z.number().int().min(MIN_VOLUME).max(MAX_VOLUME),
  loop: LoopModeSchema,
  autoplay: z.boolean(),
  filters: AudioFiltersStateSchema,
  currentTrack: TrackSchema.nullable(),
  isFavorited: z.boolean(),
  queueLength: z.number().int().nonnegative(),
  pingMs: z.number(),
  stateVersion: z.number().int().nonnegative().default(0),
  loudnessNormalization: z.boolean().default(false),
  trackVolumeOverride: z.number().int().min(0).max(150).nullable().default(null),
  streamCodec: z.string().nullable().default(null),
  streamBitrateKbps: z.number().nullable().default(null),
});
export type PlayerState = z.infer<typeof PlayerStateSchema>;

export function createEmptyQueueState(): QueueState {
  return {
    current: null,
    upcoming: [],
    previous: [],
    totalDurationMs: 0,
    stateVersion: 0,
  };
}

export function createEmptyPlayerState(): PlayerState {
  return {
    status: 'idle',
    errorMessage: null,
    connected: true,
    playing: false,
    paused: false,
    buffering: false,
    positionMs: 0,
    durationMs: 0,
    timestamp: Date.now(),
    volume: DEFAULT_VOLUME,
    loop: 'off',
    autoplay: true,
    filters: {
      activePresets: [],
      eqPreset: 'flat',
      eqBands: createFlatEqBands(),
    },
    currentTrack: null,
    isFavorited: false,
    queueLength: 0,
    pingMs: 0,
    stateVersion: 0,
    loudnessNormalization: false,
    trackVolumeOverride: null,
    streamCodec: null,
    streamBitrateKbps: null,
  };
}
