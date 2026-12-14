import { eq } from 'drizzle-orm';
import { MAX_VOLUME, MIN_VOLUME } from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';
import { trackVolumes } from '../schema.js';

export class TrackVolumeRepository {
  constructor(private readonly client: DbClient) {}

  get(trackIdentifier: string): number | null {
    if (!trackIdentifier) return null;
    const row = this.client.db
      .select({ volume: trackVolumes.volume })
      .from(trackVolumes)
      .where(eq(trackVolumes.trackIdentifier, trackIdentifier))
      .get();
    if (!row) return null;
    return Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(row.volume)));
  }

  set(trackIdentifier: string, volume: number): void {
    if (!trackIdentifier) return;
    const clamped = Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(volume)));
    const now = new Date().toISOString();
    this.client.db
      .insert(trackVolumes)
      .values({
        trackIdentifier,
        volume: clamped,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: trackVolumes.trackIdentifier,
        set: {
          volume: clamped,
          updatedAt: now,
        },
      })
      .run();
  }

  delete(trackIdentifier: string): void {
    if (!trackIdentifier) return;
    this.client.db
      .delete(trackVolumes)
      .where(eq(trackVolumes.trackIdentifier, trackIdentifier))
      .run();
  }
}
