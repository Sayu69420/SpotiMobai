import type { FastifyInstance } from 'fastify';
import {
  QueuePlayRequestSchema,
  type QueuePlayResponse,
} from '@kaijin-re-zero/shared';
import type { PlayerController } from '../../audio/playerController.js';
import { badRequest } from '../../utils/errors.js';
import { parseOrThrow } from '../auth.js';

export function registerQueueRoutes(
  app: FastifyInstance,
  deps: { controller: PlayerController },
): void {
  app.get('/api/queue', async () => {
    return deps.controller.getQueueState();
  });

  app.post('/api/queue/play', async (req): Promise<QueuePlayResponse> => {
    const body = parseOrThrow(QueuePlayRequestSchema, req.body ?? {});

    if (body.query) {
      return deps.controller.playQuery({
        query: body.query,
        source: body.source,
        mode: body.mode ?? 'end',
      });
    }

    const tracks = body.tracks ?? (body.track ? [body.track] : []);
    if (tracks.length === 0) {
      throw badRequest(
        'Provide either query, track, or tracks to play',
        'MISSING_PLAY_TARGET',
      );
    }

    return deps.controller.playTracks({
      tracks,
      mode: body.mode ?? 'end',
    });
  });
}
