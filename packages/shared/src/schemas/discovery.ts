import { z } from 'zod';
import { TrackSchema } from './track.js';

export const DailyMixSchema = z.object({
  dateKey: z.string(),
  generatedAt: z.string(),
  subtitle: z.string(),
  seedArtists: z.array(z.string()),
  tracks: z.array(TrackSchema),
});
export type DailyMix = z.infer<typeof DailyMixSchema>;

export const BecauseYouListenedSchema = z.object({
  seedTitle: z.string(),
  seedAuthor: z.string(),
  seedArtworkUrl: z.string().nullable(),
  tracks: z.array(TrackSchema),
});
export type BecauseYouListened = z.infer<typeof BecauseYouListenedSchema>;

export const DiscoveryHomeResponseSchema = z.object({
  dailyMix: DailyMixSchema,
  becauseYouListened: BecauseYouListenedSchema.nullable(),
  rediscover: z.array(TrackSchema),
});
export type DiscoveryHomeResponse = z.infer<typeof DiscoveryHomeResponseSchema>;

export const ArtistSortKeySchema = z.enum(['popularity', 'views', 'userPlays', 'releaseDate']);
export type ArtistSortKey = z.infer<typeof ArtistSortKeySchema>;

export const ArtistTrackItemSchema = z.object({
  track: TrackSchema,
  viewCount: z.number().nonnegative().nullable(),
  userPlays: z.number().int().nonnegative(),
  publishedLabel: z.string().nullable(),
  publishedDaysAgo: z.number().nonnegative().nullable(),
  popularityScore: z.number().nonnegative(),
});
export type ArtistTrackItem = z.infer<typeof ArtistTrackItemSchema>;

export const ArtistReleaseSchema = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  url: z.string().nullable(),
  trackCount: z.number().int().nonnegative().nullable(),
});
export type ArtistRelease = z.infer<typeof ArtistReleaseSchema>;

export const ArtistProfileSchema = z.object({
  artistName: z.string(),
  sanitizedName: z.string(),
  browseId: z.string().nullable().optional(),
  imageUrl: z.string().nullable(),
  bannerUrl: z.string().nullable().optional(),
  subscriberText: z.string().nullable(),
  totalUserPlays: z.number().int().nonnegative(),
  availableSorts: z.array(ArtistSortKeySchema),
  rankingFormula: z.string(),
  tracks: z.array(ArtistTrackItemSchema),
  releases: z.array(ArtistReleaseSchema),
  cachedAt: z.string(),
});
export type ArtistProfile = z.infer<typeof ArtistProfileSchema>;
