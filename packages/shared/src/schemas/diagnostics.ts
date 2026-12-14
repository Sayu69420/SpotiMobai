import { z } from 'zod';

export const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const LogEntrySchema = z.object({
  id: z.number().int(),
  timestamp: z.string(),
  level: LogLevelSchema,
  scope: z.string(),
  message: z.string(),
});
export type LogEntry = z.infer<typeof LogEntrySchema>;

export const CacheStatsSchema = z.object({
  lyricsCount: z.number().int().nonnegative(),
  searchCount: z.number().int().nonnegative(),
  paletteCount: z.number().int().nonnegative(),
  artworkCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
});
export type CacheStats = z.infer<typeof CacheStatsSchema>;

export const DiagnosticsSnapshotSchema = z.object({
  uptimeSec: z.number().nonnegative(),
  lavalinkPingMs: z.number(),
  lavalinkConnected: z.boolean(),
  lavalinkVersion: z.string().nullable().optional(),
  lavalinkMemoryUsedMb: z.number().nullable().optional(),
  lavalinkMemoryAllocatedMb: z.number().nullable().optional(),
  lavalinkMemoryReservableMb: z.number().nullable().optional(),
  lavalinkCpuLoad: z.number().nullable().optional(),
  trackTitle: z.string().nullable(),
  streamCodec: z.string().nullable(),
  streamBitrateKbps: z.number().nullable(),
  stateVersion: z.number().int().nonnegative(),
  memoryMb: z.number(),
  cacheStats: CacheStatsSchema,
  recentLogs: z.array(LogEntrySchema),
});
export type DiagnosticsSnapshot = z.infer<typeof DiagnosticsSnapshotSchema>;

export const ClientDiagnosticEventSchema = z.object({
  stage: z.enum([
    'resolve',
    'bridge',
    'demux',
    'decode',
    'audio-context',
    'recovery',
    'crossfade',
    'sink',
  ]),
  level: LogLevelSchema.default('warn'),
  message: z.string().min(1).max(600),
  playbackSessionId: z.number().int().nonnegative().optional(),
  httpStatus: z.number().int().nullable().optional(),
  mediaErrorCode: z.number().int().nullable().optional(),
  codec: z.string().nullable().optional(),
  sampleRate: z.number().int().nullable().optional(),
  positionMs: z.number().nonnegative().nullable().optional(),
  bufferedRanges: z.array(z.tuple([z.number(), z.number()])).optional(),
  trackId: z.string().nullable().optional(),
  attempt: z.number().int().nonnegative().optional(),
});
export type ClientDiagnosticEvent = z.infer<typeof ClientDiagnosticEventSchema>;
