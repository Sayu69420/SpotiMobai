import type { FastifyInstance } from 'fastify';
import { RemoteToggleBodySchema } from '@kaijin-re-zero/shared';
import type { LanRemoteService } from '../../services/lanRemoteService.js';
import { parseOrThrow } from '../auth.js';

export function registerRemoteRoutes(
  app: FastifyInstance,
  deps: { lanRemoteService: LanRemoteService },
): void {
  app.get('/api/remote/status', async () => {
    return deps.lanRemoteService.getStatus();
  });

  app.post('/api/remote/toggle', async (req) => {
    const body = parseOrThrow(RemoteToggleBodySchema, req.body ?? {});
    return deps.lanRemoteService.setEnabled(body.enabled);
  });

  app.post('/api/remote/regenerate', async () => {
    return deps.lanRemoteService.regeneratePairCode();
  });
}
