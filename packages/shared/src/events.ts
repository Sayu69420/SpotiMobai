import { z } from 'zod';
import { MAX_VOLUME, MIN_VOLUME } from './constants.js';
import { QueuePlayModeSchema, type QueuePlayMode } from './schemas/api.js';
import { LogEntrySchema, type LogEntry } from './schemas/diagnostics.js';
import {
  PlayerStateSchema,
  QueueStateSchema,
  type PlayerState,
  type QueueState,
} from './schemas/player.js';
import { RemoteStatusSchema, type RemoteStatus } from './schemas/remote.js';
import { BridgeSettingsSchema, type BridgeSettings } from './schemas/settings.js';
import { TrackSchema, type Track } from './schemas/track.js';

export const SocketAuthPayloadSchema = z.object({
  token: z.string(),
});
export interface SocketAuthPayload {
  token: string;
}

export const ToastLevelSchema = z.enum(['info', 'success', 'warning', 'error']);
export type ToastLevel = z.infer<typeof ToastLevelSchema>;

export const ToastPayloadSchema = z.object({
  level: ToastLevelSchema,
  message: z.string(),
});
export interface ToastPayload {
  level: ToastLevel;
  message: string;
}

export const LibraryUpdateKindSchema = z.enum(['history', 'favorites', 'playlists', 'local']);
export type LibraryUpdateKind = z.infer<typeof LibraryUpdateKindSchema>;

export const LibraryUpdatePayloadSchema = z.object({
  kind: LibraryUpdateKindSchema,
});
export interface LibraryUpdatePayload {
  kind: LibraryUpdateKind;
}

export const StateSnapshotPayloadSchema = z.object({
  player: PlayerStateSchema,
  queue: QueueStateSchema,
  settings: BridgeSettingsSchema,
});
export interface StateSnapshotPayload {
  player: PlayerState;
  queue: QueueState;
  settings: BridgeSettings;
}

export const RemoteCommandPayloadSchema = z.object({
  action: z.enum([
    'toggle',
    'skip',
    'previous',
    'stop',
    'loop',
    'shuffle',
    'volume',
    'seek',
    'play',
  ]),
  volume: z.number().int().min(MIN_VOLUME).max(MAX_VOLUME).optional(),
  positionMs: z.number().nonnegative().optional(),
  track: TrackSchema.optional(),
  tracks: z.array(TrackSchema).optional(),
  mode: QueuePlayModeSchema.optional(),
});
export interface RemoteCommandPayload {
  action:
    | 'toggle'
    | 'skip'
    | 'previous'
    | 'stop'
    | 'loop'
    | 'shuffle'
    | 'volume'
    | 'seek'
    | 'play';
  volume?: number;
  positionMs?: number;
  track?: Track;
  tracks?: Track[];
  mode?: QueuePlayMode;
}

export const PlayerSyncPayloadSchema = z.object({
  player: PlayerStateSchema,
  queue: QueueStateSchema,
});
export interface PlayerSyncPayload {
  player: PlayerState;
  queue: QueueState;
}

export const ServerSocketEventSchemas = {
  'state:snapshot': StateSnapshotPayloadSchema,
  'player:update': PlayerStateSchema,
  'queue:update': QueueStateSchema,
  'library:update': LibraryUpdatePayloadSchema,
  'settings:update': BridgeSettingsSchema,
  'toast:notify': ToastPayloadSchema,
  'diagnostics:log': LogEntrySchema,
  'remote:status': RemoteStatusSchema,
  'remote:command': RemoteCommandPayloadSchema,
} as const;

export const ClientSocketEventSchemas = {
  'state:request': z.object({}),
  'player:sync': PlayerSyncPayloadSchema,
  'player:seek': z.object({
    positionMs: z.number().nonnegative(),
  }),
  'player:volume': z.object({
    volume: z.number().int().min(MIN_VOLUME).max(MAX_VOLUME),
  }),
  'player:toggle': z.object({}),
  'player:skip': z.object({}),
  'player:previous': z.object({}),
  'diagnostics:subscribe': z.void(),
  'diagnostics:unsubscribe': z.void(),
} as const;

export interface ServerToClientEvents {
  'state:snapshot': (payload: StateSnapshotPayload) => void;
  'player:update': (payload: PlayerState) => void;
  'queue:update': (payload: QueueState) => void;
  'library:update': (payload: LibraryUpdatePayload) => void;
  'settings:update': (payload: BridgeSettings) => void;
  'toast:notify': (payload: ToastPayload) => void;
  'diagnostics:log': (entry: LogEntry) => void;
  'remote:status': (status: RemoteStatus) => void;
  'remote:command': (command: RemoteCommandPayload) => void;
}

export interface ClientToServerEvents {
  'state:request': (payload?: Record<string, never>) => void;
  'player:sync': (payload: PlayerSyncPayload) => void;
  'player:seek': (payload: { positionMs: number }) => void;
  'player:volume': (payload: { volume: number }) => void;
  'player:toggle': (payload?: Record<string, never>) => void;
  'player:skip': (payload?: Record<string, never>) => void;
  'player:previous': (payload?: Record<string, never>) => void;
  'diagnostics:subscribe': () => void;
  'diagnostics:unsubscribe': () => void;
}
