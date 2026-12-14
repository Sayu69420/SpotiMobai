import { eq } from 'drizzle-orm';
import type { AudioFiltersState, LoopMode, Track } from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';
import { queueSnapshots } from '../schema.js';

export interface QueueSnapshotRecord {
  guildId: string;
  voiceChannelId: string | null;
  textChannelId: string | null;
  currentTrack: Track | null;
  upcoming: Track[];
  previous: Track[];
  positionMs: number;
  loopMode: LoopMode;
  volume: number;
  filters: AudioFiltersState | null;
  updatedAt: string;
}

export class SnapshotRepository {
  constructor(private readonly client: DbClient) {}

  save(snapshot: Omit<QueueSnapshotRecord, 'updatedAt'>): void {
    const now = new Date().toISOString();
    const currentTrackJson = snapshot.currentTrack
      ? JSON.stringify(snapshot.currentTrack)
      : null;
    const upcomingJson = JSON.stringify(snapshot.upcoming.slice(0, 200));
    const previousJson = JSON.stringify(snapshot.previous.slice(0, 50));
    const filtersJson = snapshot.filters ? JSON.stringify(snapshot.filters) : null;

    this.client.db
      .insert(queueSnapshots)
      .values({
        guildId: snapshot.guildId,
        voiceChannelId: snapshot.voiceChannelId,
        textChannelId: snapshot.textChannelId,
        currentTrackJson,
        upcomingJson,
        previousJson,
        positionMs: Math.max(0, Math.round(snapshot.positionMs)),
        loopMode: snapshot.loopMode,
        volume: Math.round(snapshot.volume),
        filtersJson,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: queueSnapshots.guildId,
        set: {
          voiceChannelId: snapshot.voiceChannelId,
          textChannelId: snapshot.textChannelId,
          currentTrackJson,
          upcomingJson,
          previousJson,
          positionMs: Math.max(0, Math.round(snapshot.positionMs)),
          loopMode: snapshot.loopMode,
          volume: Math.round(snapshot.volume),
          filtersJson,
          updatedAt: now,
        },
      })
      .run();
  }

  load(guildId: string, maxAgeMs = 12 * 60 * 60 * 1000): QueueSnapshotRecord | null {
    const row = this.client.db
      .select()
      .from(queueSnapshots)
      .where(eq(queueSnapshots.guildId, guildId))
      .get();

    if (!row) return null;

    const updatedTime = Date.parse(row.updatedAt);
    if (Number.isFinite(updatedTime) && Date.now() - updatedTime > maxAgeMs) {
      this.clear(guildId);
      return null;
    }

    try {
      const currentTrack = row.currentTrackJson
        ? (JSON.parse(row.currentTrackJson) as Track)
        : null;
      const upcoming = JSON.parse(row.upcomingJson || '[]') as Track[];
      const previous = JSON.parse(row.previousJson || '[]') as Track[];
      const filters = row.filtersJson
        ? (JSON.parse(row.filtersJson) as AudioFiltersState)
        : null;
      const loopMode: LoopMode =
        row.loopMode === 'track' || row.loopMode === 'queue' ? row.loopMode : 'off';

      return {
        guildId: row.guildId,
        voiceChannelId: row.voiceChannelId ?? null,
        textChannelId: row.textChannelId ?? null,
        currentTrack,
        upcoming: Array.isArray(upcoming) ? upcoming : [],
        previous: Array.isArray(previous) ? previous : [],
        positionMs: Math.max(0, row.positionMs || 0),
        loopMode,
        volume: row.volume,
        filters,
        updatedAt: row.updatedAt,
      };
    } catch {
      this.clear(guildId);
      return null;
    }
  }

  clear(guildId: string): void {
    this.client.db.delete(queueSnapshots).where(eq(queueSnapshots.guildId, guildId)).run();
  }
}
