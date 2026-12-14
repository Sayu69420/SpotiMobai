import { z } from 'zod';

export const RemoteStatusSchema = z.object({
  enabled: z.boolean(),
  lanIp: z.string().nullable(),
  lanUrl: z.string().nullable(),
  pairCode: z.string().nullable(),
  pairUrl: z.string().nullable(),
  qrDataUrl: z.string().nullable(),
  connectedClients: z.number().int().nonnegative(),
});
export type RemoteStatus = z.infer<typeof RemoteStatusSchema>;
