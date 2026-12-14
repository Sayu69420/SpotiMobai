import type { FastifyInstance } from 'fastify';
import {
  CreateEqPresetRequestSchema,
  PlaybackSessionSchema,
  PlayerEqRequestSchema,
  PlayerFilterRequestSchema,
  PlayerLoopRequestSchema,
  PlayerSeekRequestSchema,
  PlayerTimescaleRequestSchema,
  PlayerToggleFeatureRequestSchema,
  PlayerVolumeRequestSchema,
  type DeleteResponse,
  type EqPresetsResponse,
  type PlaybackSession,
  type PlayerSnapshotResponse,
} from '@kaijin-re-zero/shared';
import type { PlayerController } from '../../audio/playerController.js';
import type { EqRepository } from '../../db/repositories/eqRepo.js';
import type { SessionRepository } from '../../db/repositories/sessionRepo.js';
import { notFound } from '../../utils/errors.js';
import { parseOrThrow } from '../auth.js';

export function registerPlayerRoutes(
  app: FastifyInstance,
  deps: { controller: PlayerController; eqRepo: EqRepository; sessionRepo?: SessionRepository },
): void {
  app.get('/api/player', async (): Promise<PlayerSnapshotResponse> => {
    return {
      player: deps.controller.getPlayerState(),
      queue: deps.controller.getQueueState(),
    };
  });

  app.post('/api/player/toggle', async () => {
    return deps.controller.toggle();
  });

  app.post('/api/player/pause', async () => {
    return deps.controller.toggle();
  });

  app.post('/api/player/resume', async () => {
    return deps.controller.toggle();
  });

  app.post('/api/player/replay', async () => {
    return deps.controller.seek(0);
  });

  app.post('/api/player/stop', async () => {
    return deps.controller.stop();
  });

  app.post('/api/player/previous', async () => {
    return deps.controller.previous();
  });

  app.post('/api/player/skip', async () => {
    return deps.controller.skip();
  });

  app.post('/api/player/seek', async (req) => {
    const body = parseOrThrow(PlayerSeekRequestSchema, req.body ?? {});
    return deps.controller.seek(body.positionMs);
  });

  app.post('/api/player/volume', async (req) => {
    const body = parseOrThrow(PlayerVolumeRequestSchema, req.body ?? {});
    return deps.controller.setVolume(body.volume);
  });

  app.post('/api/player/loop', async (req) => {
    const body = parseOrThrow(PlayerLoopRequestSchema, req.body ?? {});
    return deps.controller.setLoop(body.mode);
  });

  app.post('/api/player/shuffle', async () => {
    return deps.controller.shuffle();
  });

  app.post('/api/player/autoplay', async (req) => {
    const body = parseOrThrow(PlayerToggleFeatureRequestSchema, req.body ?? {});
    return deps.controller.setAutoplay(body.enabled);
  });

  app.post('/api/player/eq', async (req) => {
    const body = parseOrThrow(PlayerEqRequestSchema, req.body ?? {});
    return deps.controller.setEq({
      preset: body.preset,
      bands: body.bands,
    });
  });

  app.get('/api/player/eq/presets', async (): Promise<EqPresetsResponse> => {
    return {
      presets: deps.eqRepo.list(),
    };
  });

  app.post('/api/player/eq/presets', async (req) => {
    const body = parseOrThrow(CreateEqPresetRequestSchema, req.body ?? {});
    return deps.eqRepo.save(body.name, body.bands);
  });

  app.delete<{ Params: { name: string } }>(
    '/api/player/eq/presets/:name',
    async (req): Promise<DeleteResponse> => {
      const name = decodeURIComponent(req.params.name);
      const deleted = deps.eqRepo.delete(name);
      if (!deleted) {
        throw notFound(`EQ preset "${name}" not found`, 'EQ_PRESET_NOT_FOUND');
      }
      return { deleted: true };
    },
  );

  app.post('/api/player/filter', async (req) => {
    const body = parseOrThrow(PlayerFilterRequestSchema, req.body ?? {});
    return deps.controller.setFilter(body.preset, body.enabled);
  });

  app.post('/api/player/timescale', async (req) => {
    const body = parseOrThrow(PlayerTimescaleRequestSchema, req.body ?? {});
    return deps.controller.setTimescale({
      speed: body.speed,
      pitch: body.pitch,
      rate: body.rate,
    });
  });

  // --- Playback Session Persistence ---

  app.get('/api/session', async (): Promise<PlaybackSession | null> => {
    return deps.sessionRepo?.get() ?? null;
  });

  const handleSaveSession = async (req: { body?: unknown }) => {
    const body = parseOrThrow(PlaybackSessionSchema, req.body ?? {});
    deps.sessionRepo?.save(body);
    return { saved: true };
  };

  app.put('/api/session', handleSaveSession);
  app.post('/api/session', handleSaveSession);
}
