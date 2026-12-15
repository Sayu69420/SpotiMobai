import {
  ArtistProfileSchema,
  getEquivalentTrackIds,
  isSameTrackId,
  sanitizeArtistName,
  type ArtistProfile,
  type ArtistSortKey,
  type ArtistTrackItem,
} from '@kaijin-re-zero/shared';
import {
  fetchYoutubeArtistData,
  type YoutubeArtistData,
} from './fastYoutubeService';
import { readArtistCache, writeArtistCache, type HistoryRepository } from './repos';
import type { ArtistRemoteData } from './types';

const ARTIST_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export const ARTIST_RANKING_FORMULA =
  'popularity = 0.70 * normalizedLog10(views + 1) + 0.30 * normalized(userPlays) [fallback: 0.60 * normalized(userPlays) + 0.40 * relevance]';

export type FetchArtistDataFn = (
  artistName: string,
  limit?: number,
  browseId?: string | null,
) => Promise<YoutubeArtistData | ArtistRemoteData>;

/**
 * Computes popularity scores and strictly available sort keys from real metadata + user play counts.
 * Never fabricates missing metrics: if no tracks have view counts or publish dates, those sort keys
 * are omitted from `availableSorts`.
 */
export function rankArtistTracks(
  rawTracks: Array<{
    track: ArtistTrackItem['track'];
    viewCount: number | null;
    userPlays: number;
    publishedLabel: string | null;
    publishedDaysAgo: number | null;
  }>,
): { tracks: ArtistTrackItem[]; availableSorts: ArtistSortKey[]; totalUserPlays: number } {
  const maxLogViews = rawTracks.reduce((max, item) => {
    if (item.viewCount !== null && item.viewCount > 0) {
      return Math.max(max, Math.log10(item.viewCount + 1));
    }
    return max;
  }, 0);
  const maxUserPlays = rawTracks.reduce((max, item) => Math.max(max, item.userPlays), 0);
  const totalUserPlays = rawTracks.reduce((sum, item) => sum + item.userPlays, 0);
  const hasAnyViews = maxLogViews > 0;
  const hasAnyReleaseDate = rawTracks.some((t) => t.publishedDaysAgo !== null);

  const scored: ArtistTrackItem[] = rawTracks.map((item, idx) => {
    const normViews =
      hasAnyViews && item.viewCount !== null && item.viewCount > 0
        ? Math.log10(item.viewCount + 1) / maxLogViews
        : 0;
    const normPlays = maxUserPlays > 0 ? item.userPlays / maxUserPlays : 0;
    const relevance = rawTracks.length > 1 ? 1 - idx / rawTracks.length : 1;

    const popularityScore = hasAnyViews
      ? Math.round((0.7 * normViews + 0.3 * normPlays) * 10_000) / 10_000
      : Math.round((0.6 * normPlays + 0.4 * relevance) * 10_000) / 10_000;

    return {
      track: item.track,
      viewCount: item.viewCount,
      userPlays: item.userPlays,
      publishedLabel: item.publishedLabel,
      publishedDaysAgo: item.publishedDaysAgo,
      popularityScore,
    };
  });

  scored.sort((a, b) => b.popularityScore - a.popularityScore);

  const availableSorts: ArtistSortKey[] = ['popularity'];
  if (hasAnyViews) availableSorts.push('views');
  if (totalUserPlays > 0) availableSorts.push('userPlays');
  if (hasAnyReleaseDate) availableSorts.push('releaseDate');

  return { tracks: scored, availableSorts, totalUserPlays };
}

export class ArtistProfileService {
  private readonly fetchRemote: FetchArtistDataFn;

  constructor(
    private readonly historyRepo: HistoryRepository,
    fetchRemoteOrSource?: FetchArtistDataFn | {
      getArtist(name: string, browseId?: string | null, limit?: number): Promise<ArtistRemoteData>;
    },
  ) {
    if (typeof fetchRemoteOrSource === 'function') {
      this.fetchRemote = fetchRemoteOrSource;
    } else if (fetchRemoteOrSource) {
      this.fetchRemote = (name, limit, browseId) =>
        fetchRemoteOrSource.getArtist(name, browseId, limit ?? 25);
    } else {
      this.fetchRemote = (name, limit) => fetchYoutubeArtistData(name, limit);
    }
  }

  private getUserPlayCountsByTrack(): Map<string, number> {
    const rows = this.historyRepo.getCountedPlayCountsByIdentifier();
    const map = new Map<string, number>();
    for (const r of rows) {
      for (const variant of getEquivalentTrackIds(r.trackIdentifier)) {
        map.set(variant, (map.get(variant) ?? 0) + r.plays);
      }
    }
    return map;
  }

  private lookupUserPlays(map: Map<string, number>, trackIdentifier: string): number {
    for (const variant of getEquivalentTrackIds(trackIdentifier)) {
      const hit = map.get(variant);
      if (hit !== undefined) return hit;
    }
    return 0;
  }

  private readCache(artistKey: string): ArtistProfile | null {
    try {
      const row = readArtistCache(artistKey);
      if (!row) return null;
      const parsed = ArtistProfileSchema.safeParse(JSON.parse(row.payloadJson));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private writeCache(artistKey: string, profile: ArtistProfile): void {
    try {
      writeArtistCache(artistKey, JSON.stringify(profile), Date.now() + ARTIST_CACHE_TTL_MS);
    } catch {
      // Cache write failure is non-fatal
    }
  }

  async getArtistProfile(
    rawArtistName: string,
    forceRefresh = false,
    browseId?: string | null,
  ): Promise<ArtistProfile> {
    const sanitizedName = sanitizeArtistName(rawArtistName);
    const artistKey = sanitizedName.toLowerCase();
    const userPlayCounts = this.getUserPlayCountsByTrack();

    if (!forceRefresh) {
      const cached = this.readCache(artistKey);
      if (cached) {
        // Hydrate fresh live userPlays onto cached tracks so user stats are never stale
        const reRanked = rankArtistTracks(
          cached.tracks.map((item) => ({
            track: item.track,
            viewCount: item.viewCount,
            userPlays: this.lookupUserPlays(userPlayCounts, item.track.identifier),
            publishedLabel: item.publishedLabel,
            publishedDaysAgo: item.publishedDaysAgo,
          })),
        );
        return {
          ...cached,
          tracks: reRanked.tracks,
          availableSorts: reRanked.availableSorts,
          totalUserPlays: reRanked.totalUserPlays,
        };
      }
    }

    const remote = await this.fetchRemote(sanitizedName, 25, browseId);

    const seenIds: string[] = [];
    const hasSeen = (id: string) => seenIds.some((existing) => isSameTrackId(existing, id));
    const combined: Array<{
      track: ArtistTrackItem['track'];
      viewCount: number | null;
      userPlays: number;
      publishedLabel: string | null;
      publishedDaysAgo: number | null;
    }> = [];

    for (const item of remote.tracks) {
      if (hasSeen(item.track.identifier)) continue;
      seenIds.push(item.track.identifier);
      combined.push({
        track: item.track,
        viewCount: item.viewCount,
        userPlays: this.lookupUserPlays(userPlayCounts, item.track.identifier),
        publishedLabel: item.publishedLabel,
        publishedDaysAgo: item.publishedDaysAgo,
      });
    }

    const ranked = rankArtistTracks(combined);
    const remoteRich = remote as Partial<ArtistRemoteData>;
    const profile: ArtistProfile = {
      artistName: rawArtistName.trim() || sanitizedName,
      sanitizedName,
      browseId: remoteRich.browseId ?? browseId ?? null,
      imageUrl: remote.imageUrl ?? ranked.tracks[0]?.track.artworkUrl ?? null,
      bannerUrl: remoteRich.bannerUrl ?? null,
      subscriberText: remote.subscriberText,
      totalUserPlays: ranked.totalUserPlays,
      availableSorts: ranked.availableSorts,
      rankingFormula: ARTIST_RANKING_FORMULA,
      tracks: ranked.tracks,
      releases: remote.releases,
      cachedAt: new Date().toISOString(),
    };

    if (profile.tracks.length > 0) {
      this.writeCache(artistKey, profile);
    }

    return profile;
  }
}
