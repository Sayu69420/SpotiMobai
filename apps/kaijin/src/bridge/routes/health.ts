import type { FastifyInstance } from 'fastify';
import {
  PatchSettingsRequestSchema,
  type HealthStatus,
} from '@kaijin-re-zero/shared';
import type { PlayerController } from '../../audio/playerController.js';
import type { KaijinConfig } from '../../config.js';
import { extractRequestToken, parseOrThrow, verifyToken } from '../auth.js';

export function registerHealthRoutes(
  app: FastifyInstance,
  deps: { config: KaijinConfig; controller: PlayerController },
): void {
  app.get('/api/health', async (req): Promise<HealthStatus> => {
    const token = extractRequestToken(req, false);
    const authenticated = verifyToken(token, deps.config.bridgeToken);
    const llStatus = deps.controller.getLavalinkStatus();
    return {
      ok: true,
      service: 'kaijin',
      version: deps.config.version,
      lavalinkConnected: deps.controller.isLavalinkConnected(),
      lavalinkStatus: llStatus.state,
      authenticated,
    };
  });

  app.get('/api/settings', async () => {
    return deps.controller.getSettings();
  });

  app.patch('/api/settings', async (req) => {
    const body = parseOrThrow(PatchSettingsRequestSchema, req.body ?? {});
    return deps.controller.patchSettings(body);
  });
}
