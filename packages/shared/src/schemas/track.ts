import { z } from 'zod';
import { LOCAL_AUDIO_FORMATS } from '../constants.js';

export const SearchSourceSchema = z.enum([
  'youtube',
  'ytmusic',
  'spotify',
  'soundcloud',
  'bandcamp',
  'local',
  'url',
]);
export type SearchSource = z.infer<typeof SearchSourceSchema>;

export const SearchFilterSourceSchema = z.enum([
  'all',
  'youtube',
  'ytmusic',
  'spotify',
  'soundcloud',
  'bandcamp',
  'local',
  'url',
]);
export type SearchFilterSource = z.infer<typeof SearchFilterSourceSchema>;

export const RequesterOriginSchema = z.enum(['app', 're-zero', 'autoplay']);
export type RequesterOrigin = z.infer<typeof RequesterOriginSchema>;

export const RequesterSchema = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  origin: RequesterOriginSchema,
});
export type Requester = z.infer<typeof RequesterSchema>;

export const TrackSchema = z.object({
  queueItemId: z.string().optional(),
  encoded: z.string(),
  identifier: z.string(),
  title: z.string(),
  author: z.string(),
  durationMs: z.number().nonnegative(),
  isStream: z.boolean(),
  isSeekable: z.boolean(),
  uri: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  source: SearchSourceSchema,
  isrc: z.string().nullable().optional(),
  album: z.string().nullable().optional(),
  artistBrowseId: z.string().nullable().optional(),
  localPath: z.string().nullable().optional(),
  requester: RequesterSchema.nullable().optional(),
  loudnessDb: z.number().nullable().optional(),
  replayGainDb: z.number().nullable().optional(),
});
export type Track = z.infer<typeof TrackSchema>;

export const LocalAudioFormatSchema = z.enum(LOCAL_AUDIO_FORMATS);

export const LocalAudioFileSchema = z.object({
  id: z.string(),
  filename: z.string(),
  relativePath: z.string(),
  title: z.string(),
  artist: z.string(),
  album: z.string().nullable(),
  durationMs: z.number().nonnegative(),
  format: LocalAudioFormatSchema,
  sizeBytes: z.number().nonnegative(),
  artworkUrl: z.string().nullable(),
  loudnessDb: z.number().nullable().optional(),
  replayGainDb: z.number().nullable().optional(),
});
export type LocalAudioFile = z.infer<typeof LocalAudioFileSchema>;

export const SearchLoadTypeSchema = z.enum(['track', 'playlist', 'search', 'empty', 'error']);
export type SearchLoadType = z.infer<typeof SearchLoadTypeSchema>;

export const SearchResultSchema = z.object({
  source: SearchFilterSourceSchema,
  loadType: SearchLoadTypeSchema,
  playlistName: z.string().nullable().optional(),
  tracks: z.array(TrackSchema),
  providerErrors: z.record(z.string(), z.string()).optional(),
  needsSpotifyAuth: z.boolean().optional(),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;
