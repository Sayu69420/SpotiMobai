import { eq, lt } from 'drizzle-orm';
import type { CacheStats } from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';
import { localCache } from '../schema.js';

export type CacheNamespace = 'lyrics' | 'search' | 'palette' | 'artwork' | 'stream';

const MAX_ENTRIES_PER_NAMESPACE: Record<CacheNamespace, number> = {
  lyrics: 400,
  search: 300,
  palette: 500,
  artwork: 300,
  stream: 200,
};

export class CacheRepository {
  constructor(private readonly client: DbClient) {}

  private buildKey(namespace: CacheNamespace, key: string): string {
    return `${namespace}:${key}`;
  }

  get<T>(namespace: CacheNamespace, key: string): T | undefined {
    const cacheKey = this.buildKey(namespace, key);
    const now = Date.now();
    const row = this.client.db
      .select()
      .from(localCache)
      .where(eq(localCache.cacheKey, cacheKey))
      .get();

    if (!row) return undefined;

    if (row.expiresAt <= now) {
      this.client.db.delete(localCache).where(eq(localCache.cacheKey, cacheKey)).run();
      return undefined;
    }

    this.client.db
      .update(localCache)
      .set({ lastAccessedAt: now })
      .where(eq(localCache.cacheKey, cacheKey))
      .run();

    try {
      return JSON.parse(row.payloadJson) as T;
    } catch {
      this.client.db.delete(localCache).where(eq(localCache.cacheKey, cacheKey)).run();
      return undefined;
    }
  }

  set<T>(namespace: CacheNamespace, key: string, value: T, ttlMs: number): void {
    const cacheKey = this.buildKey(namespace, key);
    const now = Date.now();
    const payloadJson = JSON.stringify(value);
    const sizeBytes = Buffer.byteLength(payloadJson, 'utf8');
    const expiresAt = now + Math.max(1000, ttlMs);

    this.client.db
      .insert(localCache)
      .values({
        cacheKey,
        namespace,
        payloadJson,
        sizeBytes,
        expiresAt,
        lastAccessedAt: now,
      })
      .onConflictDoUpdate({
        target: localCache.cacheKey,
        set: {
          namespace,
          payloadJson,
          sizeBytes,
          expiresAt,
          lastAccessedAt: now,
        },
      })
      .run();

    this.prune(namespace);
  }

  delete(namespace: CacheNamespace, key: string): void {
    const cacheKey = this.buildKey(namespace, key);
    this.client.db.delete(localCache).where(eq(localCache.cacheKey, cacheKey)).run();
  }

  clearAll(): void {
    this.client.db.delete(localCache).run();
  }

  prune(namespace?: CacheNamespace): void {
    const now = Date.now();
    // 1. Delete all expired rows
    this.client.db.delete(localCache).where(lt(localCache.expiresAt, now)).run();

    // 2. Enforce per-namespace LRU cap
    const targets: CacheNamespace[] = namespace
      ? [namespace]
      : ['lyrics', 'search', 'palette', 'artwork', 'stream'];

    for (const ns of targets) {
      const cap = MAX_ENTRIES_PER_NAMESPACE[ns];
      const countRow = this.client.sqlite
        .prepare<[string], { cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM local_cache WHERE namespace = ?',
        )
        .get(ns);
      const count = countRow?.cnt ?? 0;
      if (count > cap) {
        const toDelete = count - cap;
        this.client.sqlite
          .prepare<[string, number]>(
            `DELETE FROM local_cache WHERE cache_key IN (
               SELECT cache_key FROM local_cache
               WHERE namespace = ?
               ORDER BY last_accessed_at ASC
               LIMIT ?
             )`,
          )
          .run(ns, toDelete);
      }
    }
  }

  stats(): CacheStats {
    const now = Date.now();
    this.client.db.delete(localCache).where(lt(localCache.expiresAt, now)).run();

    const rows = this.client.sqlite
      .prepare<[], { namespace: string; cnt: number; total_bytes: number }>(
        `SELECT namespace, COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM local_cache
         GROUP BY namespace`,
      )
      .all();

    let lyricsCount = 0;
    let searchCount = 0;
    let paletteCount = 0;
    let artworkCount = 0;
    let totalBytes = 0;

    for (const r of rows) {
      totalBytes += Number(r.total_bytes || 0);
      if (r.namespace === 'lyrics') lyricsCount = Number(r.cnt || 0);
      else if (r.namespace === 'search') searchCount = Number(r.cnt || 0);
      else if (r.namespace === 'palette') paletteCount = Number(r.cnt || 0);
      else if (r.namespace === 'artwork') artworkCount = Number(r.cnt || 0);
    }

    return {
      lyricsCount,
      searchCount,
      paletteCount,
      artworkCount,
      totalBytes,
    };
  }
}
