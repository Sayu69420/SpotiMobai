import { eq } from 'drizzle-orm';
import {
  AUDIO_FILTER_PRESETS,
  DEFAULT_VOLUME,
  MAX_VOLUME,
  MIN_VOLUME,
  createFlatEqBands,
  type AudioFilterPreset,
  type EqualizerBand,
  type LoopMode,
} from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';
import { appSettings, guildSettings } from '../schema.js';
import { normalizeEqBands } from './eqRepo.js';

const FILTER_SET = new Set<string>(AUDIO_FILTER_PRESETS);

export interface GuildSettingsRecord {
  guildId: string;
  volume: number;
  loopMode: LoopMode;
  autoplay: boolean;
  stay247: boolean;
  eqPreset: string;
  eqBands: EqualizerBand[];
  activeFilters: AudioFilterPreset[];
  lastVoiceChannelId: string | null;
  lastTextChannelId: string | null;
}

export type GuildSettingsPatch = Partial<Omit<GuildSettingsRecord, 'guildId'>>;

function parseLoopMode(raw: string | null | undefined): LoopMode {
  if (raw === 'track' || raw === 'queue' || raw === 'off') return raw;
  return 'off';
}

function parseActiveFilters(raw: string | null | undefined): AudioFilterPreset[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (v): v is AudioFilterPreset => typeof v === 'string' && FILTER_SET.has(v),
      );
    }
  } catch {
    // Ignore parse error
  }
  return [];
}

function parseEqBands(raw: string | null | undefined): EqualizerBand[] {
  if (!raw) return createFlatEqBands();
  try {
    const parsed = JSON.parse(raw) as EqualizerBand[];
    if (Array.isArray(parsed)) return normalizeEqBands(parsed);
  } catch {
    // Ignore parse error
  }
  return createFlatEqBands();
}

export class SettingsRepository {
  constructor(private readonly client: DbClient) {}

  getGuildSettings(guildId: string, fallbackVolume: number = DEFAULT_VOLUME): GuildSettingsRecord {
    const row = this.client.db
      .select()
      .from(guildSettings)
      .where(eq(guildSettings.guildId, guildId))
      .get();

    if (!row) {
      return {
        guildId,
        volume: Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, fallbackVolume)),
        loopMode: 'off',
        autoplay: true,
        stay247: false,
        eqPreset: 'flat',
        eqBands: createFlatEqBands(),
        activeFilters: [],
        lastVoiceChannelId: null,
        lastTextChannelId: null,
      };
    }

    return {
      guildId: row.guildId,
      volume: Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, row.volume)),
      loopMode: parseLoopMode(row.loopMode),
      autoplay: row.autoplay === 1,
      stay247: row.stay247 === 1,
      eqPreset: row.eqPreset || 'flat',
      eqBands: parseEqBands(row.eqBandsJson),
      activeFilters: parseActiveFilters(row.activeFiltersJson),
      lastVoiceChannelId: row.lastVoiceChannelId ?? null,
      lastTextChannelId: row.lastTextChannelId ?? null,
    };
  }

  upsertGuildSettings(
    guildId: string,
    patch: GuildSettingsPatch,
    fallbackVolume: number = DEFAULT_VOLUME,
  ): GuildSettingsRecord {
    const current = this.getGuildSettings(guildId, fallbackVolume);
    const next: GuildSettingsRecord = {
      guildId,
      volume:
        patch.volume !== undefined
          ? Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(patch.volume)))
          : current.volume,
      loopMode: patch.loopMode ?? current.loopMode,
      autoplay: patch.autoplay ?? current.autoplay,
      stay247: patch.stay247 ?? current.stay247,
      eqPreset: patch.eqPreset ?? current.eqPreset,
      eqBands: patch.eqBands ? normalizeEqBands(patch.eqBands) : current.eqBands,
      activeFilters: patch.activeFilters ?? current.activeFilters,
      lastVoiceChannelId:
        patch.lastVoiceChannelId !== undefined
          ? patch.lastVoiceChannelId
          : current.lastVoiceChannelId,
      lastTextChannelId:
        patch.lastTextChannelId !== undefined
          ? patch.lastTextChannelId
          : current.lastTextChannelId,
    };

    const now = new Date().toISOString();
    this.client.db
      .insert(guildSettings)
      .values({
        guildId,
        volume: next.volume,
        loopMode: next.loopMode,
        autoplay: next.autoplay ? 1 : 0,
        stay247: next.stay247 ? 1 : 0,
        eqPreset: next.eqPreset,
        eqBandsJson: JSON.stringify(next.eqBands),
        activeFiltersJson: JSON.stringify(next.activeFilters),
        lastVoiceChannelId: next.lastVoiceChannelId,
        lastTextChannelId: next.lastTextChannelId,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: guildSettings.guildId,
        set: {
          volume: next.volume,
          loopMode: next.loopMode,
          autoplay: next.autoplay ? 1 : 0,
          stay247: next.stay247 ? 1 : 0,
          eqPreset: next.eqPreset,
          eqBandsJson: JSON.stringify(next.eqBands),
          activeFiltersJson: JSON.stringify(next.activeFilters),
          lastVoiceChannelId: next.lastVoiceChannelId,
          lastTextChannelId: next.lastTextChannelId,
          updatedAt: now,
        },
      })
      .run();

    return next;
  }

  getAppSetting(key: string): string | null {
    const row = this.client.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, key))
      .get();
    return row ? row.value : null;
  }

  setAppSetting(key: string, value: string): void {
    const now = new Date().toISOString();
    this.client.db
      .insert(appSettings)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value, updatedAt: now },
      })
      .run();
  }

  deleteAppSetting(key: string): void {
    this.client.db.delete(appSettings).where(eq(appSettings.key, key)).run();
  }

  getAllAppSettings(): Record<string, string> {
    const rows = this.client.db.select().from(appSettings).all();
    const out: Record<string, string> = {};
    for (const row of rows) {
      out[row.key] = row.value;
    }
    return out;
  }
}
