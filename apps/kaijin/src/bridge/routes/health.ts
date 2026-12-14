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
    const audioEngine = deps.controller.getAudioEngineStatus();
    return {
      ok: true,
      service: 'kaijin',
      version: deps.config.version,
      engineReady: deps.controller.isAudioEngineReady(),
      audioEngine,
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
