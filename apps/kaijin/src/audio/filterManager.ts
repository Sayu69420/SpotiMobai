import {
  AUDIO_FILTER_PRESETS,
  createFlatEqBands,
  type AudioFilterPreset,
  type AudioFiltersState,
  type EqualizerBand,
  type TimescaleState,
} from '@kaijin-re-zero/shared';
import { EqRepository, normalizeEqBands } from '../db/repositories/eqRepo.js';
import type { SettingsRepository } from '../db/repositories/settingsRepo.js';
import { badRequest, notFound } from '../utils/errors.js';

const LOCAL_PROFILE_KEY = 'local-pc';
const TIMESCALE_PRESETS = new Set<AudioFilterPreset>(['nightcore', 'slowed', 'vaporwave']);

export class KaijinFilterManager {
  private customTimescale: TimescaleState | null = null;

  constructor(
    private readonly settingsRepo: SettingsRepository,
    private readonly eqRepo: EqRepository,
  ) {}

  getFiltersState(): AudioFiltersState {
    const gs = this.settingsRepo.getGuildSettings(LOCAL_PROFILE_KEY);
    return {
      activePresets: [...gs.activeFilters],
      eqPreset: gs.eqPreset,
      eqBands: gs.eqBands.map((b) => ({ ...b })),
      ...(this.customTimescale ? { timescale: { ...this.customTimescale } } : {}),
    };
  }

  setTimescale(timescale: TimescaleState): AudioFiltersState {
    const clamped: TimescaleState = {
      speed: Math.max(0.5, Math.min(2.0, timescale.speed)),
      pitch: Math.max(0.5, Math.min(2.0, timescale.pitch)),
      rate: Math.max(0.5, Math.min(2.0, timescale.rate)),
    };
    const isNeutral =
      Math.abs(clamped.speed - 1) < 0.005 &&
      Math.abs(clamped.pitch - 1) < 0.005 &&
      Math.abs(clamped.rate - 1) < 0.005;

    this.customTimescale = isNeutral ? null : clamped;
    return this.getFiltersState();
  }

  setEq(input: { preset?: string; bands?: EqualizerBand[] }): AudioFiltersState {
    let eqPreset = 'custom';
    let eqBands: EqualizerBand[];

    const trimmedPreset = input.preset?.trim();
    const hasBands = Array.isArray(input.bands) && input.bands.length > 0;

    if (trimmedPreset && trimmedPreset.toLowerCase() === 'custom' && hasBands) {
      eqPreset = 'custom';
      eqBands = normalizeEqBands(input.bands!);
    } else if (trimmedPreset) {
      const found = this.eqRepo.getByName(trimmedPreset);
      if (!found) {
        throw notFound(`EQ preset "${trimmedPreset}" not found`, 'EQ_PRESET_NOT_FOUND');
      }
      eqPreset = found.name;
      eqBands = found.bands.map((b) => ({ ...b }));
    } else if (hasBands) {
      eqPreset = 'custom';
      eqBands = normalizeEqBands(input.bands!);
    } else {
      throw badRequest('Either preset or bands must be provided', 'INVALID_EQ_REQUEST');
    }

    const updated = this.settingsRepo.upsertGuildSettings(LOCAL_PROFILE_KEY, {
      eqPreset,
      eqBands,
    });

    return {
      activePresets: updated.activeFilters,
      eqPreset: updated.eqPreset,
      eqBands: updated.eqBands,
      ...(this.customTimescale ? { timescale: { ...this.customTimescale } } : {}),
    };
  }

  setFilterPreset(
    preset: AudioFilterPreset | 'reset',
    enabled?: boolean,
  ): AudioFiltersState {
    const current = this.settingsRepo.getGuildSettings(LOCAL_PROFILE_KEY);

    if (preset === 'reset') {
      this.customTimescale = null;
      const updated = this.settingsRepo.upsertGuildSettings(LOCAL_PROFILE_KEY, {
        activeFilters: [],
        eqPreset: 'flat',
        eqBands: createFlatEqBands(),
      });
      return {
        activePresets: updated.activeFilters,
        eqPreset: updated.eqPreset,
        eqBands: updated.eqBands,
      };
    }

    if (!AUDIO_FILTER_PRESETS.includes(preset)) {
      throw badRequest(`Unknown audio filter preset "${preset}"`, 'INVALID_FILTER_PRESET');
    }

    const active = new Set<AudioFilterPreset>(current.activeFilters);
    const shouldEnable = enabled !== undefined ? enabled : !active.has(preset);

    if (shouldEnable) {
      if (TIMESCALE_PRESETS.has(preset)) {
        for (const tsPreset of TIMESCALE_PRESETS) {
          active.delete(tsPreset);
        }
      }
      active.add(preset);
    } else {
      active.delete(preset);
    }

    const updated = this.settingsRepo.upsertGuildSettings(LOCAL_PROFILE_KEY, {
      activeFilters: Array.from(active),
    });

    return {
      activePresets: updated.activeFilters,
      eqPreset: updated.eqPreset,
      eqBands: updated.eqBands,
      ...(this.customTimescale ? { timescale: { ...this.customTimescale } } : {}),
    };
  }
}
