import {
  getEquivalentTrackIds,
  parseCanonicalTrackId,
  sanitizeArtistName,
  sanitizeDailyMixSubtitle,
  sanitizeTrackTitle,
  type BecauseYouListened,
  type DailyMix,
  type DiscoveryHomeResponse,
  type SearchFilterSource,
  type SearchResult,
  type Track,
} from '@kaijin-re-zero/shared';
import { createLogger } from './logger';
import { extractYoutubeVideoId, fastYoutubeSearch, fetchYoutubeRelatedTracks } from './fastYoutubeService';
import {
  addDismissedIdentifier,
  clearCachedDailyMix,
  getCachedDailyMix,
  getDismissedIdentifiers,
  saveCachedDailyMix,
  type FavoritesRepository,
  type HistoryRepository,
} from './repos';

const log = createLogger('service:discovery');

const TARGET_MIX_SIZE = 20;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

function getTodayDateKey(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeTrackKey(track: Pick<Track, 'identifier' | 'title' | 'author'>): string {
  if (track.identifier) {
    return `id:${parseCanonicalTrackId(track.identifier).canonicalId}`;
  }
  return `ta:${track.title.trim().toLowerCase()}::${track.author.trim().toLowerCase()}`;
}

function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

export interface DiscoveryDeps {
  historyRepo: HistoryRepository;
  favoritesRepo: FavoritesRepository;
  search: (query: string, source: SearchFilterSource, limit: number) => Promise<SearchResult>;
  getUpNext: (videoIdOrCanonical: string, limit: number) => Promise<Track[]>;
  isAudioEngineReady: () => boolean;
}

export class DiscoveryService {
  constructor(private readonly deps: DiscoveryDeps) {}

  async getDailyMix(forceRefresh = false): Promise<DailyMix> {
    const dateKey = getTodayDateKey();

    if (!forceRefresh) {
      const cached = this.loadCachedMix(dateKey);
      if (cached && cached.tracks.length > 0) {
        return cached;
      }
    }

    const mix = await this.generateDailyMix(dateKey);
    if (mix.tracks.length > 0) {
      this.saveCachedMix(mix);
    }
    return mix;
  }

  getDismissedIdentifiers(): Set<string> {
    try {
      return getDismissedIdentifiers();
    } catch {
      return new Set();
    }
  }

  dismissTrack(trackIdentifier: string): void {
    const id = trackIdentifier.trim();
    if (!id) return;
    addDismissedIdentifier(id);
    this.clearCache();
  }

  async getHomeDiscovery(): Promise<DiscoveryHomeResponse> {
    const dismissed = this.getDismissedIdentifiers();
    const isDismissed = (t: Track) =>
      getEquivalentTrackIds(t.identifier).some((v) => dismissed.has(v));

    const [dailyMix, becauseYouListened] = await Promise.all([
      this.getDailyMix(false),
      this.buildBecauseYouListened(),
    ]);
    const rediscover = this.buildRediscover().filter((t) => !isDismissed(t));

    return {
      dailyMix: {
        ...dailyMix,
        tracks: dailyMix.tracks.filter((t) => !isDismissed(t)),
      },
      becauseYouListened: becauseYouListened
        ? {
            ...becauseYouListened,
            tracks: becauseYouListened.tracks.filter((t) => !isDismissed(t)),
          }
        : null,
      rediscover,
    };
  }

  clearCache(): void {
    clearCachedDailyMix();
  }

  async getRelatedTracks(seed: Track, excludeIds: string[] = [], limit = 6): Promise<Track[]> {
    const clampedLimit = Math.max(1, Math.min(15, limit));
    const excludedIds = new Set<string>();
    const addExcluded = (id: string | null | undefined) => {
      for (const v of getEquivalentTrackIds(id)) excludedIds.add(v);
    };

    for (const recentId of this.deps.historyRepo.getRecentIdentifiers(35)) {
      addExcluded(recentId);
    }
    for (const dismissedId of this.getDismissedIdentifiers()) {
      addExcluded(dismissedId);
    }
    addExcluded(seed.identifier);
    for (const id of excludeIds) {
      addExcluded(id);
    }

    const seedTitleKey = `ta:${sanitizeTrackTitle(seed.title, seed.author).toLowerCase()}::${sanitizeArtistName(seed.author).toLowerCase()}`;
    const seenKeys = new Set<string>([seedTitleKey]);
    const results: Track[] = [];

    const tryPush = (candidate: Track): boolean => {
      if (!candidate.identifier) return false;
      if (getEquivalentTrackIds(candidate.identifier).some((v) => excludedIds.has(v))) {
        return false;
      }
      if (candidate.isStream) return false;
      if (candidate.durationMs > 15 * 60 * 1000) return false;
      const tKey = `ta:${sanitizeTrackTitle(candidate.title, candidate.author).toLowerCase()}::${sanitizeArtistName(candidate.author).toLowerCase()}`;
      if (seenKeys.has(tKey)) return false;
      addExcluded(candidate.identifier);
      seenKeys.add(tKey);
      results.push(candidate);
      return true;
    };

    // 1. Primary: YT Music Up Next / radio
    const ytId = extractYoutubeVideoId(seed.uri ?? seed.identifier);
    if (ytId) {
      let related: Track[] = [];
      try {
        related = await this.deps.getUpNext(ytId, clampedLimit * 2);
      } catch (err) {
        log.debug(`Up-next fetch failed for ${ytId}:`, err);
      }
      for (const item of related) {
        tryPush(item);
        if (results.length >= clampedLimit) return results;
      }
    }

    // 2. Fallback: YouTube Music search by clean artist + title
    const cleanArtist = sanitizeArtistName(seed.author);
    const cleanTitle = sanitizeTrackTitle(seed.title, seed.author);
    const query =
      cleanArtist && cleanArtist !== 'Unknown Artist'
        ? `${cleanArtist} ${cleanTitle} mix`
        : `${cleanTitle} mix`;

    try {
      const searched = (await this.deps.search(query, 'ytmusic', 12)).tracks;
      for (const item of searched) {
        tryPush(item);
        if (results.length >= clampedLimit) return results;
      }
    } catch (err) {
      log.debug(`Related fallback search failed for "${query}":`, err);
    }

    return results;
  }

  private loadCachedMix(dateKey: string): DailyMix | null {
    try {
      const mix = getCachedDailyMix(dateKey);
      if (!mix) return null;
      const seedArtists = Array.isArray(mix.seedArtists) ? mix.seedArtists : [];
      const tracks = Array.isArray(mix.tracks) ? mix.tracks : [];
      return {
        dateKey: mix.dateKey,
        generatedAt: mix.generatedAt,
        subtitle: sanitizeDailyMixSubtitle(mix.subtitle, seedArtists),
        seedArtists,
        tracks,
      };
    } catch {
      return null;
    }
  }

  private saveCachedMix(mix: DailyMix): void {
    saveCachedDailyMix(mix);
  }

  private async generateDailyMix(dateKey: string): Promise<DailyMix> {
    const seen = new Set<string>();
    const familiarPool: Track[] = [];
    const freshPool: Track[] = [];
    const seedArtistsSet = new Set<string>();

    const favorites = this.deps.favoritesRepo.list();
    const stats = this.deps.historyRepo.getStats(15, favorites.length, 0);
    const recent = this.deps.historyRepo.listRecent({ limit: 30, unique: true });

    const addUnique = (target: Track[], track: Track): boolean => {
      const key = normalizeTrackKey(track);
      const titleKey = `ta:${track.title.trim().toLowerCase()}::${track.author.trim().toLowerCase()}`;
      if (seen.has(key) || seen.has(titleKey)) return false;
      seen.add(key);
      seen.add(titleKey);
      target.push(track);
      return true;
    };

    // ~40% familiar tracks (8 tracks) from favorites + top played
    const familiarCandidates = shuffleArray<Track>([
      ...favorites.slice(0, 12),
      ...stats.topTracks.map((t) => t.track),
      ...recent.slice(0, 10),
    ]);

    for (const track of familiarCandidates) {
      if (familiarPool.length >= 8) break;
      if (addUnique(familiarPool, track) && track.author && track.author !== 'Unknown Artist') {
        seedArtistsSet.add(track.author);
      }
    }

    for (const artistStat of stats.topArtists.slice(0, 5)) {
      if (artistStat.author) seedArtistsSet.add(artistStat.author);
    }

    const seedArtists = Array.from(seedArtistsSet).slice(0, 4);

    // ~60% fresh related tracks via search when engine ready
    if (this.deps.isAudioEngineReady() && seedArtists.length > 0) {
      const queries = seedArtists.slice(0, 3).map((artist) => `${artist} mix`);
      for (const q of queries) {
        if (freshPool.length >= TARGET_MIX_SIZE - familiarPool.length) break;
        try {
          const res = await this.deps.search(q, 'ytmusic', 8);
          for (const candidate of res.tracks) {
            if (freshPool.length >= TARGET_MIX_SIZE - familiarPool.length) break;
            addUnique(freshPool, candidate);
          }
        } catch (err) {
          log.debug(`Daily mix related search failed for "${q}":`, err);
        }
      }
    }

    // Fill remainder from familiar candidates if fewer remote tracks returned
    for (const track of familiarCandidates) {
      if (familiarPool.length + freshPool.length >= TARGET_MIX_SIZE) break;
      addUnique(familiarPool, track);
    }

    // Interleave familiar & fresh tracks smoothly
    const combined: Track[] = [];
    const shuffledFamiliar = shuffleArray(familiarPool);
    const shuffledFresh = shuffleArray(freshPool);
    const maxLen = Math.max(shuffledFamiliar.length, shuffledFresh.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (i < shuffledFamiliar.length) combined.push(shuffledFamiliar[i]);
      if (i < shuffledFresh.length) combined.push(shuffledFresh[i]);
    }

    const rawSubtitle =
      seedArtists.length > 0
        ? `Made with ${seedArtists.slice(0, 3).join(', ')}`
        : 'Curated from your listening history and favorites';
    const subtitle = sanitizeDailyMixSubtitle(rawSubtitle, seedArtists);

    return {
      dateKey,
      generatedAt: new Date().toISOString(),
      subtitle,
      seedArtists,
      tracks: combined.slice(0, 25),
    };
  }

  private async buildBecauseYouListened(): Promise<BecauseYouListened | null> {
    const recent = this.deps.historyRepo.listRecent({ limit: 5, unique: true });
    const seed = recent.find((t) => t.author && t.author !== 'Unknown Artist') ?? recent[0];
    if (!seed) return null;

    const tracks: Track[] = [];
    const seen = new Set<string>([normalizeTrackKey(seed)]);

    if (this.deps.isAudioEngineReady()) {
      try {
        const query =
          seed.author && seed.author !== 'Unknown Artist'
            ? `${seed.author} ${seed.title}`
            : seed.title;
        const res = await this.deps.search(query, 'ytmusic', 10);
        for (const candidate of res.tracks) {
          const key = normalizeTrackKey(candidate);
          if (seen.has(key)) continue;
          seen.add(key);
          tracks.push(candidate);
          if (tracks.length >= 8) break;
        }
      } catch (err) {
        log.debug(`Because-you-listened search failed for "${seed.title}":`, err);
      }
    }

    if (tracks.length === 0) return null;

    return {
      seedTitle: seed.title,
      seedAuthor: seed.author,
      seedArtworkUrl: seed.artworkUrl,
      tracks,
    };
  }

  private buildRediscover(): Track[] {
    const favs = this.deps.favoritesRepo.list();
    if (favs.length === 0) return [];

    const lastPlayedMap = this.deps.historyRepo.getLastPlayedMap();

    const cutoff = Date.now() - FOURTEEN_DAYS_MS;
    const stale = favs.filter((f) => {
      const variants = getEquivalentTrackIds(f.identifier);
      let last = 0;
      for (const v of variants) {
        const ts = lastPlayedMap.get(v);
        if (ts !== undefined && ts > last) last = ts;
      }
      return last === 0 || last < cutoff;
    });

    if (stale.length > 0) {
      return stale.slice(0, 10);
    }

    const sortedByOldest = [...favs].sort((a, b) => {
      const lastOf = (id: string) => {
        let last = 0;
        for (const v of getEquivalentTrackIds(id)) {
          const ts = lastPlayedMap.get(v);
          if (ts !== undefined && ts > last) last = ts;
        }
        return last;
      };
      return lastOf(a.identifier) - lastOf(b.identifier);
    });
    return sortedByOldest.slice(0, 10);
  }
}

export { fastYoutubeSearch, fetchYoutubeRelatedTracks };
