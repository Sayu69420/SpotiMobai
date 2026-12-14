import { desc, eq, sql } from 'drizzle-orm';
import {
  SearchSourceSchema,
  type FavoriteEntry,
  type SearchSource,
  type Track,
} from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';
import { favorites } from '../schema.js';

function normalizeSource(raw: string): SearchSource {
  const parsed = SearchSourceSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'url';
}

export class FavoritesRepository {
  constructor(private readonly client: DbClient) {}

  list(): FavoriteEntry[] {
    const rows = this.client.db
      .select()
      .from(favorites)
      .orderBy(desc(favorites.favoritedAt))
      .all();

    return rows.map((row) => ({
      encoded: row.trackEncoded,
      identifier: row.trackIdentifier,
      title: row.title,
      author: row.author,
      durationMs: row.durationMs,
      isStream: row.durationMs === 0,
      isSeekable: row.durationMs > 0,
      uri: row.uri,
      artworkUrl: row.artworkUrl,
      source: normalizeSource(row.source),
      localPath: row.localPath,
      favoritedAt: row.favoritedAt,
    }));
  }

  isFavorited(trackIdentifier: string): boolean {
    const row = this.client.db
      .select({ id: favorites.trackIdentifier })
      .from(favorites)
      .where(eq(favorites.trackIdentifier, trackIdentifier))
      .get();
    return Boolean(row);
  }

  getIdentifierSet(): Set<string> {
    const rows = this.client.db
      .select({ id: favorites.trackIdentifier })
      .from(favorites)
      .all();
    return new Set(rows.map((r) => r.id));
  }

  toggle(track: Track): { isFavorited: boolean; item?: FavoriteEntry } {
    const existing = this.client.db
      .select()
      .from(favorites)
      .where(eq(favorites.trackIdentifier, track.identifier))
      .get();

    if (existing) {
      this.client.db
        .delete(favorites)
        .where(eq(favorites.trackIdentifier, track.identifier))
        .run();
      return { isFavorited: false };
    }

    const now = new Date().toISOString();
    const durationMs = Math.max(0, Math.round(track.durationMs || 0));

    this.client.db
      .insert(favorites)
      .values({
        trackIdentifier: track.identifier,
        trackEncoded: track.encoded,
        title: track.title,
        author: track.author,
        durationMs,
        uri: track.uri ?? null,
        artworkUrl: track.artworkUrl ?? null,
        source: track.source,
        localPath: track.localPath ?? null,
        favoritedAt: now,
      })
      .run();

    const item: FavoriteEntry = {
      encoded: track.encoded,
      identifier: track.identifier,
      title: track.title,
      author: track.author,
      durationMs,
      isStream: track.isStream,
      isSeekable: track.isSeekable,
      uri: track.uri ?? null,
      artworkUrl: track.artworkUrl ?? null,
      source: track.source,
      localPath: track.localPath ?? null,
      favoritedAt: now,
    };

    return { isFavorited: true, item };
  }

  count(): number {
    const row = this.client.db
      .select({ count: sql<number>`count(*)` })
      .from(favorites)
      .get();
    return Number(row?.count ?? 0);
  }
}
