import { desc, sql } from 'drizzle-orm';
import {
  getEquivalentTrackIds,
  parseCanonicalTrackId,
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
    const variants = getEquivalentTrackIds(trackIdentifier);
    if (variants.length === 0) return false;
    const placeholders = variants.map(() => '?').join(', ');
    const row = this.client.sqlite
      .prepare<string[], { track_identifier: string }>(
        `SELECT track_identifier FROM favorites WHERE track_identifier IN (${placeholders}) LIMIT 1`,
      )
      .get(...variants);
    return Boolean(row);
  }

  getIdentifierSet(): Set<string> {
    const rows = this.client.db
      .select({ id: favorites.trackIdentifier })
      .from(favorites)
      .all();
    const out = new Set<string>();
    for (const r of rows) {
      out.add(r.id);
      const parsed = parseCanonicalTrackId(r.id);
      if (parsed.canonicalId) out.add(parsed.canonicalId);
      if (parsed.prefix === 'yt' && parsed.rawId) out.add(parsed.rawId);
    }
    return out;
  }

  toggle(track: Track): { isFavorited: boolean; item?: FavoriteEntry } {
    const variants = getEquivalentTrackIds(track.identifier);
    const placeholders = variants.map(() => '?').join(', ');
    const existing =
      variants.length > 0
        ? this.client.sqlite
            .prepare<string[], { track_identifier: string }>(
              `SELECT track_identifier FROM favorites WHERE track_identifier IN (${placeholders}) LIMIT 1`,
            )
            .get(...variants)
        : undefined;

    if (existing) {
      this.client.sqlite
        .prepare<string[]>(`DELETE FROM favorites WHERE track_identifier IN (${placeholders})`)
        .run(...variants);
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
