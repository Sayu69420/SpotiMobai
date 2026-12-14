import {
  BUILTIN_EQ_PRESET_NAMES,
  EQ_BAND_COUNT,
  EQ_GAIN_MAX,
  EQ_GAIN_MIN,
  createFlatEqBands,
  resolveEqPresetAlias,
  type EqPresetRecord,
  type EqualizerBand,
} from '@kaijin-re-zero/shared';
import { badRequest, forbidden } from '../../utils/errors.js';
import type { DbClient } from '../client.js';
import { eqPresets } from '../schema.js';

const BUILTIN_SET = new Set<string>(BUILTIN_EQ_PRESET_NAMES);

export function normalizeEqBands(bands: EqualizerBand[]): EqualizerBand[] {
  const result = createFlatEqBands();
  for (const item of bands) {
    const band = Math.round(item.band);
    if (band >= 0 && band < EQ_BAND_COUNT) {
      const clampedGain = Math.max(EQ_GAIN_MIN, Math.min(EQ_GAIN_MAX, Number(item.gain) || 0));
      result[band] = {
        band,
        gain: Math.round(clampedGain * 1000) / 1000,
      };
    }
  }
  return result;
}

function parseBandsJson(raw: string): EqualizerBand[] {
  try {
    const parsed = JSON.parse(raw) as EqualizerBand[];
    if (Array.isArray(parsed)) {
      return normalizeEqBands(parsed);
    }
  } catch {
    // Fallback to flat bands if corrupted
  }
  return createFlatEqBands();
}

export class EqRepository {
  constructor(private readonly client: DbClient) {}

  list(): EqPresetRecord[] {
    const rows = this.client.db.select().from(eqPresets).all();
    const mapped: EqPresetRecord[] = rows.map((row) => ({
      name: row.name,
      isBuiltin: row.isBuiltin === 1,
      bands: parseBandsJson(row.bandsJson),
    }));

    const builtinOrder = new Map<string, number>(
      BUILTIN_EQ_PRESET_NAMES.map((name, idx) => [name, idx]),
    );

    mapped.sort((a, b) => {
      if (a.isBuiltin && b.isBuiltin) {
        return (
          (builtinOrder.get(a.name.toLowerCase()) ?? 99) -
          (builtinOrder.get(b.name.toLowerCase()) ?? 99)
        );
      }
      if (a.isBuiltin) return -1;
      if (b.isBuiltin) return 1;
      return a.name.localeCompare(b.name);
    });

    return mapped;
  }

  getByName(name: string): EqPresetRecord | null {
    const canonical = resolveEqPresetAlias(name);
    const row = this.client.sqlite
      .prepare<
        [string, string],
        { name: string; bands_json: string; is_builtin: number }
      >(
        `SELECT name, bands_json, is_builtin FROM eq_presets WHERE name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE LIMIT 1`,
      )
      .get(name.trim(), canonical);

    if (!row) return null;
    return {
      name: row.name,
      isBuiltin: row.is_builtin === 1,
      bands: parseBandsJson(row.bands_json),
    };
  }

  save(name: string, bands: EqualizerBand[]): EqPresetRecord {
    const cleanName = name.trim();
    if (!cleanName) {
      throw badRequest('Preset name cannot be empty', 'INVALID_PRESET_NAME');
    }
    if (BUILTIN_SET.has(cleanName.toLowerCase())) {
      throw forbidden(
        `Cannot overwrite built-in EQ preset "${cleanName}"`,
        'BUILTIN_PRESET_PROTECTED',
      );
    }

    const normalized = normalizeEqBands(bands);
    const now = new Date().toISOString();

    this.client.sqlite
      .prepare(
        `
        INSERT INTO eq_presets (name, bands_json, is_builtin, updated_at)
        VALUES (?, ?, 0, ?)
        ON CONFLICT(name) DO UPDATE SET
          bands_json = excluded.bands_json,
          updated_at = excluded.updated_at
        WHERE eq_presets.is_builtin = 0
      `,
      )
      .run(cleanName, JSON.stringify(normalized), now);

    return {
      name: cleanName,
      isBuiltin: false,
      bands: normalized,
    };
  }

  delete(name: string): boolean {
    const existing = this.getByName(name);
    if (!existing) return false;
    if (existing.isBuiltin) {
      throw forbidden(
        `Cannot delete built-in EQ preset "${existing.name}"`,
        'BUILTIN_PRESET_PROTECTED',
      );
    }

    const res = this.client.sqlite
      .prepare(`DELETE FROM eq_presets WHERE name = ? COLLATE NOCASE AND is_builtin = 0`)
      .run(name.trim());
    return res.changes > 0;
  }
}
