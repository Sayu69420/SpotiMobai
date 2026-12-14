import { z } from 'zod';
import { TrackSchema } from './track.js';

export const PlaylistSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  coverUrl: z.string().nullable(),
  trackCount: z.number().int().nonnegative(),
  totalDurationMs: z.number().nonnegative(),
  sourceUrl: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PlaylistSummary = z.infer<typeof PlaylistSummarySchema>;

export const PlaylistTrackSchema = TrackSchema.extend({
  entryId: z.string(),
  position: z.number().int().nonnegative(),
  addedAt: z.string(),
});
export type PlaylistTrack = z.infer<typeof PlaylistTrackSchema>;

export const PlaylistSchema = PlaylistSummarySchema.extend({
  tracks: z.array(PlaylistTrackSchema),
});
export type Playlist = z.infer<typeof PlaylistSchema>;

export const FavoriteEntrySchema = TrackSchema.extend({
  favoritedAt: z.string(),
});
export type FavoriteEntry = z.infer<typeof FavoriteEntrySchema>;

export const HistoryEntrySchema = TrackSchema.extend({
  historyId: z.number().int(),
  playedAt: z.string(),
  playCount: z.number().int().nonnegative().optional(),
  listenedMs: z.number().nonnegative().optional(),
  countedPlay: z.boolean().optional(),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

export const TopTrackStatSchema = z.object({
  track: TrackSchema,
  playCount: z.number().int().nonnegative(),
  lastPlayedAt: z.string(),
});
export type TopTrackStat = z.infer<typeof TopTrackStatSchema>;

export const TopArtistStatSchema = z.object({
  author: z.string(),
  playCount: z.number().int().nonnegative(),
});
export type TopArtistStat = z.infer<typeof TopArtistStatSchema>;

export const ListeningStatsSchema = z.object({
  totalPlays: z.number().int().nonnegative(),
  totalDurationMs: z.number().nonnegative(),
  uniqueTracks: z.number().int().nonnegative(),
  favoritesCount: z.number().int().nonnegative(),
  playlistsCount: z.number().int().nonnegative(),
  topTracks: z.array(TopTrackStatSchema),
  topArtists: z.array(TopArtistStatSchema),
});
export type ListeningStats = z.infer<typeof ListeningStatsSchema>;

export const LyricsLineSchema = z.object({
  timeMs: z.number().nonnegative(),
  text: z.string(),
});
export type LyricsLine = z.infer<typeof LyricsLineSchema>;

export const LyricsResultSchema = z.object({
  synced: z.boolean(),
  lines: z.array(LyricsLineSchema),
  plainLyrics: z.string().nullable(),
  trackName: z.string(),
  artistName: z.string(),
  albumName: z.string().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  source: z.literal('lrclib'),
});
export type LyricsResult = z.infer<typeof LyricsResultSchema>;
