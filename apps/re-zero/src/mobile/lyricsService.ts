import type { LyricsLine, LyricsResult } from '@kaijin-re-zero/shared';
import { createLogger } from './logger';
import { mobileFetch } from './net';
import { storeGetJson, storeSetJson } from './storage';

const log = createLogger('service:lyrics');

const LRCLIB_BASE = 'https://lrclib.net';
const USER_AGENT = 'ReZero/1.0.0 (Kaijin-Bridge)';
const HIT_TTL_MS = 30 * 60 * 1000;
const MISS_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 250;

interface LrcLibRecord {
  id: number;
  name?: string;
  trackName?: string;
  artistName?: string;
  albumName?: string | null;
  duration?: number | null;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
}

interface CacheEntry {
  value: LyricsResult | null;
  expiresAt: number;
}

const NOISE_PATTERNS: RegExp[] = [
  /\s*[\(\[](?:official\s+)?(?:music\s+)?video[\)\]]/gi,
  /\s*[\(\[](?:official\s+)?audio[\)\]]/gi,
  /\s*[\(\[](?:official\s+)?lyric(?:s)?(?:\s+video)?[\)\]]/gi,
  /\s*[\(\[](?:official\s+)?visualizer[\)\]]/gi,
  /\s*[\(\[](?:official\s+)?mv[\)\]]/gi,
  /\s*[\(\[](?:hd|hq|4k|8k|remastered(?:\s+\d{4})?|explicit|clean|live|acoustic)[\)\]]/gi,
  /\s*[\(\[]?(?:ft\.?|feat\.?|featuring)\s+[^\)\]\-]+[\)\]]?/gi,
  /\s*\|\s*.*$/g,
];

export function cleanTrackTitle(raw: string): string {
  let cleaned = raw.trim();
  for (const pattern of NOISE_PATTERNS) cleaned = cleaned.replace(pattern, '');
  return cleaned.replace(/\s{2,}/g, ' ').trim();
}

export function cleanArtistName(raw: string): string {
  return raw
    .replace(/\s*-\s*topic$/i, '')
    .replace(/\bvevo$/i, '')
    .replace(/\bofficial$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function parseSyncedLyrics(lrc: string): LyricsLine[] {
  const lines: LyricsLine[] = [];
  const tagRegex = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const rawLine of lrc.split(/\r?\n/)) {
    const timestamps: number[] = [];
    tagRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    let lastEnd = 0;
    while ((match = tagRegex.exec(rawLine)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fracRaw = match[3] ?? '0';
      const millis =
        fracRaw.length === 3
          ? Number(fracRaw)
          : fracRaw.length === 2
            ? Number(fracRaw) * 10
            : Number(fracRaw) * 100;
      timestamps.push(minutes * 60_000 + seconds * 1000 + millis);
      lastEnd = match.index + match[0].length;
    }
    if (timestamps.length === 0) continue;
    const text = rawLine.slice(lastEnd).trim();
    for (const timeMs of timestamps) lines.push({ timeMs, text });
  }
  lines.sort((a, b) => a.timeMs - b.timeMs);
  return lines;
}

function splitArtistTitleFromTitle(title: string, artist: string): { title: string; artist: string } {
  const separatorMatch = /^(.+?)\s+[-–—]\s+(.+)$/.exec(title);
  if (separatorMatch) {
    const left = separatorMatch[1].trim();
    const right = separatorMatch[2].trim();
    if (left.length >= 2 && right.length >= 2) return { artist: left, title: right };
  }
  return { title, artist };
}

function toLyricsResult(record: LrcLibRecord): LyricsResult | null {
  const syncedRaw = record.syncedLyrics?.trim() || null;
  const plainRaw = record.plainLyrics?.trim() || null;
  if (!syncedRaw && !plainRaw) return null;
  const lines = syncedRaw ? parseSyncedLyrics(syncedRaw) : [];
  return {
    synced: lines.length > 0,
    lines,
    plainLyrics: plainRaw,
    trackName: record.trackName || record.name || 'Unknown Track',
    artistName: record.artistName || 'Unknown Artist',
    albumName: record.albumName ?? null,
    durationMs:
      typeof record.duration === 'number' && Number.isFinite(record.duration)
        ? Math.round(record.duration * 1000)
        : null,
    source: 'lrclib',
  };
}

type PersistedLyricsCache = Record<string, { value: LyricsResult | null; persistedAt: number }>;
const LYRICS_CACHE_KEY = 'lyricsCache';

export class LyricsService {
  private readonly cache = new Map<string, CacheEntry>();
  private persisted: PersistedLyricsCache | null = null;

  private loadPersisted(): PersistedLyricsCache {
    if (!this.persisted) {
      const stored = storeGetJson<PersistedLyricsCache>(LYRICS_CACHE_KEY, {});
      this.persisted = stored && typeof stored === 'object' ? stored : {};
    }
    return this.persisted;
  }

  private savePersisted(): void {
    const data = this.loadPersisted();
    const keys = Object.keys(data);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys
        .sort((a, b) => (data[a]?.persistedAt ?? 0) - (data[b]?.persistedAt ?? 0))
        .slice(0, keys.length - MAX_CACHE_ENTRIES)
        .forEach((k) => delete data[k]);
    }
    storeSetJson(LYRICS_CACHE_KEY, data);
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  private cacheKey(title: string, artist: string, durationMs?: number): string {
    const durBucket = durationMs ? Math.round(durationMs / 5000) : 0;
    return `${title.trim().toLowerCase()}::${artist.trim().toLowerCase()}::${durBucket}`;
  }

  private getCached(key: string): LyricsResult | null | undefined {
    const entry = this.cache.get(key);
    if (entry) {
      if (Date.now() > entry.expiresAt) this.cache.delete(key);
      else return entry.value;
    }
    const persisted = this.loadPersisted()[key];
    if (persisted !== undefined) {
      const ttl = persisted.value ? 24 * 60 * 60 * 1000 : MISS_TTL_MS;
      if (Date.now() - persisted.persistedAt <= ttl) {
        this.cache.set(key, {
          value: persisted.value,
          expiresAt: persisted.persistedAt + (persisted.value ? HIT_TTL_MS : MISS_TTL_MS),
        });
        return persisted.value;
      }
      delete this.loadPersisted()[key];
    }
    return undefined;
  }

  private setCached(key: string, value: LyricsResult | null): void {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    const ttlMs = value ? HIT_TTL_MS : MISS_TTL_MS;
    this.cache.set(key, { value, expiresAt: Date.now() + ttlMs });
    const data = this.loadPersisted();
    data[key] = { value, persistedAt: Date.now() };
    this.savePersisted();
  }

  async fetchLyrics(params: {
    title: string;
    artist?: string;
    durationMs?: number;
  }): Promise<LyricsResult | null> {
    const rawTitle = params.title.trim();
    const rawArtist = (params.artist ?? '').trim();
    if (!rawTitle) return null;

    const key = this.cacheKey(rawTitle, rawArtist, params.durationMs);
    const cached = this.getCached(key);
    if (cached !== undefined) return cached;

    const durationSec =
      params.durationMs && params.durationMs > 0 ? Math.round(params.durationMs / 1000) : undefined;
    const cleanedTitle = cleanTrackTitle(rawTitle);
    const cleanedArtist = cleanArtistName(rawArtist);

    if (cleanedArtist) {
      const direct = await this.queryGet(cleanedTitle, cleanedArtist, durationSec);
      if (direct) {
        this.setCached(key, direct);
        return direct;
      }
    }

    const split = splitArtistTitleFromTitle(cleanedTitle, cleanedArtist);
    if (split.title !== cleanedTitle || (split.artist && split.artist !== cleanedArtist)) {
      const splitDirect = await this.queryGet(
        cleanTrackTitle(split.title),
        cleanArtistName(split.artist),
        durationSec,
      );
      if (splitDirect) {
        this.setCached(key, splitDirect);
        return splitDirect;
      }
    }

    const searchQuery = cleanedArtist ? `${cleanedArtist} ${cleanedTitle}` : cleanedTitle;
    let found = await this.querySearch(searchQuery, durationSec);

    if (!found && split.title) {
      found = await this.querySearch(
        split.artist && split.title !== cleanedTitle
          ? `${split.artist} ${split.title}`
          : cleanTrackTitle(split.title),
        durationSec,
      );
    }

    this.setCached(key, found);
    return found;
  }

  private async fetchJson<T>(url: string): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await mobileFetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch (err) {
      log.debug(`LRCLIB request failed (${url}):`, err);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async queryGet(
    trackName: string,
    artistName: string,
    durationSec?: number,
  ): Promise<LyricsResult | null> {
    const qs = new URLSearchParams({ track_name: trackName, artist_name: artistName });
    if (durationSec && durationSec > 0) qs.set('duration', String(durationSec));
    const record = await this.fetchJson<LrcLibRecord>(`${LRCLIB_BASE}/api/get?${qs.toString()}`);
    if (!record) return null;
    return toLyricsResult(record);
  }

  private async querySearch(query: string, durationSec?: number): Promise<LyricsResult | null> {
    const qs = new URLSearchParams({ q: query });
    const records = await this.fetchJson<LrcLibRecord[]>(`${LRCLIB_BASE}/api/search?${qs.toString()}`);
    if (!Array.isArray(records) || records.length === 0) return null;

    const candidates = records
      .map((rec) => ({ rec, parsed: toLyricsResult(rec) }))
      .filter((item): item is { rec: LrcLibRecord; parsed: LyricsResult } => item.parsed !== null);
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      if (a.parsed.synced !== b.parsed.synced) return a.parsed.synced ? -1 : 1;
      if (durationSec && a.rec.duration && b.rec.duration) {
        return Math.abs(a.rec.duration - durationSec) - Math.abs(b.rec.duration - durationSec);
      }
      return 0;
    });
    return candidates[0].parsed;
  }
}
