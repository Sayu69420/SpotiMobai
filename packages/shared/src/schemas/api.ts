import { z } from 'zod';
import { MAX_VOLUME, MIN_VOLUME } from '../constants.js';
import {
  FavoriteEntrySchema,
  HistoryEntrySchema,
  LyricsResultSchema,
  PlaylistSummarySchema,
} from './library.js';
import {
  AudioFilterPresetSchema,
  EqPresetRecordSchema,
  EqualizerBandSchema,
  LoopModeSchema,
  PlayerStateSchema,
  QueueStateSchema,
} from './player.js';
import {
  CacheMaxSizeGbSchema,
  LoudnessModeSchema,
  SpeedFxPrefsSchema,
  SpotifyModeSchema,
  YtDlpSourceSchema,
} from './settings.js';
import {
  LocalAudioFileSchema,
  SearchFilterSourceSchema,
  TrackSchema,
} from './track.js';

// --- Standard Error Envelope ---

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const DeleteResponseSchema = z.object({
  deleted: z.literal(true),
});
export type DeleteResponse = z.infer<typeof DeleteResponseSchema>;

// --- Settings ---

export const PatchSettingsRequestSchema = z.object({
  musicDir: z.string().min(1).optional(),
  defaultVolume: z.number().int().min(MIN_VOLUME).max(MAX_VOLUME).optional(),
  loudnessNormalization: z.boolean().optional(),
  loudnessMode: LoudnessModeSchema.optional(),
  smoothVolumeRamp: z.boolean().optional(),
  lanRemoteEnabled: z.boolean().optional(),
  spotifyClientId: z.string().trim().optional(),
  spotifyClientSecret: z.string().trim().optional(),
});
export type PatchSettingsRequest = z.infer<typeof PatchSettingsRequestSchema>;

export const UpdateSettingsBodySchema = PatchSettingsRequestSchema;
export type UpdateSettingsBody = z.infer<typeof UpdateSettingsBodySchema>;

// --- Player & DSP ---

export const PlayerSnapshotResponseSchema = z.object({
  player: PlayerStateSchema,
  queue: QueueStateSchema,
});
export type PlayerSnapshotResponse = z.infer<typeof PlayerSnapshotResponseSchema>;

export const PlayerActionRequestSchema = z.object({});
export type PlayerActionRequest = z.infer<typeof PlayerActionRequestSchema>;

export const PlayerSkipRequestSchema = z.object({
  count: z.number().int().min(1).optional(),
});
export type PlayerSkipRequest = z.infer<typeof PlayerSkipRequestSchema>;

export const PlayerSeekRequestSchema = z.object({
  positionMs: z.number().nonnegative(),
});
export type PlayerSeekRequest = z.infer<typeof PlayerSeekRequestSchema>;

export const PlayerVolumeRequestSchema = z.object({
  volume: z.number().int().min(MIN_VOLUME).max(MAX_VOLUME),
});
export type PlayerVolumeRequest = z.infer<typeof PlayerVolumeRequestSchema>;

export const PlayerLoopRequestSchema = z.object({
  mode: LoopModeSchema,
});
export type PlayerLoopRequest = z.infer<typeof PlayerLoopRequestSchema>;

export const PlayerToggleFeatureRequestSchema = z.object({
  enabled: z.boolean(),
});
export type PlayerToggleFeatureRequest = z.infer<typeof PlayerToggleFeatureRequestSchema>;

export const PlayerEqRequestSchema = z.object({
  preset: z.string().min(1).optional(),
  bands: z.array(EqualizerBandSchema).optional(),
});
export type PlayerEqRequest = z.infer<typeof PlayerEqRequestSchema>;

export const EqPresetsResponseSchema = z.object({
  presets: z.array(EqPresetRecordSchema),
});
export type EqPresetsResponse = z.infer<typeof EqPresetsResponseSchema>;

export const CreateEqPresetRequestSchema = z.object({
  name: z.string().trim().min(1).max(40),
  bands: z.array(EqualizerBandSchema).min(1).max(15),
});
export type CreateEqPresetRequest = z.infer<typeof CreateEqPresetRequestSchema>;

export const PlayerFilterRequestSchema = z.object({
  preset: z.union([AudioFilterPresetSchema, z.literal('reset')]),
  enabled: z.boolean().optional(),
});
export type PlayerFilterRequest = z.infer<typeof PlayerFilterRequestSchema>;

export const PlayerTimescaleRequestSchema = z.object({
  speed: z.number().min(0.5).max(2.0).default(1),
  pitch: z.number().min(0.5).max(2.0).default(1),
  rate: z.number().min(0.5).max(2.0).default(1),
});
export type PlayerTimescaleRequest = z.infer<typeof PlayerTimescaleRequestSchema>;

// --- Queue ---

export const QueuePlayModeSchema = z.enum(['now', 'next', 'end']);
export type QueuePlayMode = z.infer<typeof QueuePlayModeSchema>;

export const QueuePlayRequestSchema = z.object({
  query: z.string().min(1).optional(),
  track: TrackSchema.optional(),
  tracks: z.array(TrackSchema).optional(),
  source: SearchFilterSourceSchema.optional(),
  mode: QueuePlayModeSchema.optional(),
});
export type QueuePlayRequest = z.infer<typeof QueuePlayRequestSchema>;

export const QueuePlayResponseSchema = z.object({
  player: PlayerStateSchema,
  queue: QueueStateSchema,
  addedCount: z.number().int().nonnegative(),
});
export type QueuePlayResponse = z.infer<typeof QueuePlayResponseSchema>;

export const QueueJumpRequestSchema = z.object({
  queueItemId: z.string().min(1),
});
export type QueueJumpRequest = z.infer<typeof QueueJumpRequestSchema>;

export const QueueMoveRequestSchema = z.object({
  fromIndex: z.number().int().nonnegative(),
  toIndex: z.number().int().nonnegative(),
});
export type QueueMoveRequest = z.infer<typeof QueueMoveRequestSchema>;

// --- Search & Local Files ---

export const SearchQuerySchema = z.object({
  q: z.string().min(1),
  source: SearchFilterSourceSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
export type SearchQuery = z.infer<typeof SearchQuerySchema>;

export const LocalFilesQuerySchema = z.object({
  q: z.string().optional(),
});
export type LocalFilesQuery = z.infer<typeof LocalFilesQuerySchema>;

export const LocalFilesResponseSchema = z.object({
  files: z.array(LocalAudioFileSchema),
  musicDir: z.string(),
});
export type LocalFilesResponse = z.infer<typeof LocalFilesResponseSchema>;

export const LocalRescanResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  files: z.array(LocalAudioFileSchema),
});
export type LocalRescanResponse = z.infer<typeof LocalRescanResponseSchema>;

// --- History, Stats, Favorites, Playlists, Lyrics ---

export const HistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  unique: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((v) => v === true || v === 'true' || v === '1')
    .optional(),
});
export type HistoryQuery = z.infer<typeof HistoryQuerySchema>;

export const HistoryResponseSchema = z.object({
  items: z.array(HistoryEntrySchema),
});
export type HistoryResponse = z.infer<typeof HistoryResponseSchema>;

export const StatsQuerySchema = z.object({
  topLimit: z.coerce.number().int().min(1).max(50).optional(),
});
export type StatsQuery = z.infer<typeof StatsQuerySchema>;

export const FavoritesResponseSchema = z.object({
  items: z.array(FavoriteEntrySchema),
});
export type FavoritesResponse = z.infer<typeof FavoritesResponseSchema>;

export const FavoriteToggleRequestSchema = z.object({
  track: TrackSchema,
});
export type FavoriteToggleRequest = z.infer<typeof FavoriteToggleRequestSchema>;

export const FavoriteToggleResponseSchema = z.object({
  isFavorited: z.boolean(),
  item: FavoriteEntrySchema.optional(),
});
export type FavoriteToggleResponse = z.infer<typeof FavoriteToggleResponseSchema>;

export const PlaylistsResponseSchema = z.object({
  playlists: z.array(PlaylistSummarySchema),
});
export type PlaylistsResponse = z.infer<typeof PlaylistsResponseSchema>;

export const CreatePlaylistRequestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).nullable().optional(),
});
export type CreatePlaylistRequest = z.infer<typeof CreatePlaylistRequestSchema>;

export const UpdatePlaylistRequestSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(500).nullable().optional(),
});
export type UpdatePlaylistRequest = z.infer<typeof UpdatePlaylistRequestSchema>;

export const AddPlaylistTracksRequestSchema = z.object({
  track: TrackSchema.optional(),
  tracks: z.array(TrackSchema).optional(),
});
export type AddPlaylistTracksRequest = z.infer<typeof AddPlaylistTracksRequestSchema>;

export const ReorderPlaylistTracksRequestSchema = z.object({
  fromIndex: z.number().int().nonnegative(),
  toIndex: z.number().int().nonnegative(),
});
export type ReorderPlaylistTracksRequest = z.infer<typeof ReorderPlaylistTracksRequestSchema>;

export const PlayPlaylistModeSchema = z.enum(['replace', 'append']);
export type PlayPlaylistMode = z.infer<typeof PlayPlaylistModeSchema>;

export const PlayPlaylistRequestSchema = z.object({
  shuffle: z.boolean().optional(),
  mode: PlayPlaylistModeSchema.optional(),
});
export type PlayPlaylistRequest = z.infer<typeof PlayPlaylistRequestSchema>;

export const ImportPlaylistRequestSchema = z.object({
  url: z.url(),
  name: z.string().trim().min(1).max(100).optional(),
});
export type ImportPlaylistRequest = z.infer<typeof ImportPlaylistRequestSchema>;

export const LyricsQuerySchema = z.object({
  title: z.string().min(1).optional(),
  artist: z.string().optional(),
  durationMs: z.coerce.number().nonnegative().optional(),
});
export type LyricsQuery = z.infer<typeof LyricsQuerySchema>;

export const LyricsResponseSchema = LyricsResultSchema.nullable();
export type LyricsResponse = z.infer<typeof LyricsResponseSchema>;

// --- History Recording, Listening Commit, Session, Cache & Remote ---

export const RecordHistoryBodySchema = z.object({
  track: TrackSchema,
  origin: z.enum(['app', 're-zero', 're-zero-local', 'autoplay']).default('re-zero-local'),
});
export type RecordHistoryBody = z.infer<typeof RecordHistoryBodySchema>;

export const ListeningCommitRequestSchema = z.object({
  playSessionId: z.string().min(1),
  track: TrackSchema,
  deltaListenedMs: z.number().nonnegative(),
  totalListenedMs: z.number().nonnegative(),
  countedPlay: z.boolean(),
});
export type ListeningCommitRequest = z.infer<typeof ListeningCommitRequestSchema>;

export const PlaybackSessionSchema = z.object({
  currentTrack: TrackSchema.nullable(),
  positionMs: z.number().nonnegative(),
  upcoming: z.array(TrackSchema),
  previous: z.array(TrackSchema),
  loop: LoopModeSchema,
  autoplay: z.boolean(),
  volume: z.number().int().min(MIN_VOLUME).max(MAX_VOLUME),
  eqPreset: z.string(),
  eqBands: z.array(EqualizerBandSchema),
  activeFilters: z.array(AudioFilterPresetSchema),
  speedFx: SpeedFxPrefsSchema,
  updatedAt: z.string(),
});
export type PlaybackSession = z.infer<typeof PlaybackSessionSchema>;

export const CachePaletteBodySchema = z.object({
  key: z.string().min(1),
  palette: z.unknown(),
});
export type CachePaletteBody = z.infer<typeof CachePaletteBodySchema>;

export const RemoteToggleBodySchema = z.object({
  enabled: z.boolean(),
});
export type RemoteToggleBody = z.infer<typeof RemoteToggleBodySchema>;

// --- Related Autoplay, Media Cache & Clear History ---

export const RelatedTracksRequestSchema = z.object({
  track: TrackSchema,
  excludeIds: z.array(z.string()).max(100).optional(),
  limit: z.number().int().min(1).max(15).optional(),
});
export type RelatedTracksRequest = z.infer<typeof RelatedTracksRequestSchema>;

export const RelatedTracksResponseSchema = z.object({
  tracks: z.array(TrackSchema),
});
export type RelatedTracksResponse = z.infer<typeof RelatedTracksResponseSchema>;

export const MediaCacheStatsSchema = z.object({
  cacheDir: z.string(),
  totalUsedBytes: z.number().nonnegative(),
  yourMusicBytes: z.number().nonnegative(),
  cacheBytes: z.number().nonnegative(),
  audioCacheBytes: z.number().nonnegative(),
  artworkCacheBytes: z.number().nonnegative(),
  lyricsCacheBytes: z.number().nonnegative(),
  freeDiskBytes: z.number().nonnegative(),
  totalDiskBytes: z.number().nonnegative(),
  maxCacheSizeGb: CacheMaxSizeGbSchema,
  maxCacheSizeBytes: z.number().nonnegative().nullable(),
  cachedTrackCount: z.number().int().nonnegative(),
  localTrackCount: z.number().int().nonnegative(),
});
export type MediaCacheStats = z.infer<typeof MediaCacheStatsSchema>;

export const CachedTrackEntrySchema = TrackSchema.extend({
  cacheKey: z.string(),
  sizeBytes: z.number().nonnegative(),
  cachedAt: z.string(),
  lastAccessedAt: z.string(),
  codec: z.string().nullable().optional(),
});
export type CachedTrackEntry = z.infer<typeof CachedTrackEntrySchema>;

export const CachedTracksResponseSchema = z.object({
  tracks: z.array(CachedTrackEntrySchema),
});
export type CachedTracksResponse = z.infer<typeof CachedTracksResponseSchema>;

export const PatchCacheConfigRequestSchema = z.object({
  maxCacheSizeGb: CacheMaxSizeGbSchema,
});
export type PatchCacheConfigRequest = z.infer<typeof PatchCacheConfigRequestSchema>;

export const ClearHistoryResponseSchema = z.object({
  cleared: z.literal(true),
  deletedCount: z.number().int().nonnegative(),
});
export type ClearHistoryResponse = z.infer<typeof ClearHistoryResponseSchema>;

// --- Audio Sources & Engine Management ---

export const SpotifyCredentialsRequestSchema = z.object({
  clientId: z.string().trim().optional(),
  clientSecret: z.string().trim().optional(),
  clear: z.boolean().optional(),
});
export type SpotifyCredentialsRequest = z.infer<typeof SpotifyCredentialsRequestSchema>;

export const SpotifyCredentialsResponseSchema = z.object({
  configured: z.boolean(),
  mode: SpotifyModeSchema,
  clientIdPreview: z.string().nullable(),
});
export type SpotifyCredentialsResponse = z.infer<typeof SpotifyCredentialsResponseSchema>;

export const YtDlpCheckUpdateResponseSchema = z.object({
  currentVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
  updateAvailable: z.boolean(),
  releaseUrl: z.string().nullable(),
  source: YtDlpSourceSchema,
  error: z.string().nullable().optional(),
});
export type YtDlpCheckUpdateResponse = z.infer<typeof YtDlpCheckUpdateResponseSchema>;

export const YtDlpUpdateResponseSchema = z.object({
  updated: z.boolean(),
  previousVersion: z.string().nullable(),
  version: z.string().nullable(),
  path: z.string().nullable(),
  source: YtDlpSourceSchema,
  message: z.string(),
});
export type YtDlpUpdateResponse = z.infer<typeof YtDlpUpdateResponseSchema>;
