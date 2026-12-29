import { z } from 'zod';

export const CloudSyncOptionsSchema = z.object({
  playlists: z.boolean().default(true),
  favorites: z.boolean().default(true),
  history: z.boolean().default(true),
  preferences: z.boolean().default(true),
  session: z.boolean().default(true),
});
export type CloudSyncOptions = z.infer<typeof CloudSyncOptionsSchema>;

export const CloudSyncStateSchema = z.enum([
  'unconfigured',
  'signed-out',
  'synced',
  'syncing',
  'offline',
  'error',
]);
export type CloudSyncState = z.infer<typeof CloudSyncStateSchema>;

export const CloudAuthLinkModeSchema = z.enum(['link-current', 'create-new']);
export type CloudAuthLinkMode = z.infer<typeof CloudAuthLinkModeSchema>;

export const CloudAccountStatusSchema = z.object({
  configured: z.boolean(),
  googleOAuthConfigured: z.boolean(),
  signedIn: z.boolean(),
  profileId: z.string().nullable().default(null),
  uid: z.string().nullable().default(null),
  email: z.string().nullable().default(null),
  displayName: z.string().nullable().default(null),
  emailVerified: z.boolean().default(false),
  provider: z.string().nullable().default(null),
  syncEnabled: z.boolean().default(false),
  syncState: CloudSyncStateSchema.default('signed-out'),
  pendingChanges: z.number().int().nonnegative().default(0),
  lastSyncedAt: z.string().nullable().default(null),
  lastError: z.string().nullable().default(null),
  syncOptions: CloudSyncOptionsSchema.default({
    playlists: true,
    favorites: true,
    history: true,
    preferences: true,
    session: true,
  }),
  oauthPending: z.boolean().default(false),
});
export type CloudAccountStatus = z.infer<typeof CloudAccountStatusSchema>;
