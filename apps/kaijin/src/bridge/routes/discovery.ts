import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { QueuePlayModeSchema, RelatedTracksRequestSchema } from '@kaijin-re-zero/shared';
import type { PlayerController } from '../../audio/playerController.js';
import type { ArtistProfileService } from '../../services/artistProfileService.js';
import type { DiscoveryService } from '../../services/discoveryService.js';
import { badRequest } from '../../utils/errors.js';
import { parseOrThrow } from '../auth.js';

const PlayDailyMixBodySchema = z.object({
  mode: QueuePlayModeSchema.optional(),
});

const DismissTrackBodySchema = z.object({
  trackIdentifier: z.string().min(1),
});

export function registerDiscoveryRoutes(
  app: FastifyInstance,
  deps: {
    controller: PlayerController;
    discoveryService: DiscoveryService;
    artistProfileService?: ArtistProfileService;
  },
): void {
  app.get('/api/discovery/home', async () => {
    return deps.discoveryService.getHomeDiscovery();
  });

  app.post('/api/discovery/daily-mix/refresh', async () => {
    return deps.discoveryService.getDailyMix(true);
  });

  app.post('/api/discovery/related', async (req) => {
    const body = parseOrThrow(RelatedTracksRequestSchema, req.body ?? {});
    const tracks = await deps.discoveryService.getRelatedTracks(
      body.track,
      body.excludeIds ?? [],
      body.limit ?? 6,
    );
    return { tracks };
  });

  app.post('/api/discovery/dismiss', async (req) => {
    const body = parseOrThrow(DismissTrackBodySchema, req.body ?? {});
    deps.discoveryService.dismissTrack(body.trackIdentifier);
    deps.controller.notifyLibraryUpdated('history');
    return { dismissed: true };
  });

  app.get<{ Params: { name: string }; Querystring: { refresh?: string; browseId?: string } }>(
    '/api/artists/:name',
    async (req) => {
      const name = decodeURIComponent(req.params.name ?? '').trim();
      if (!name) {
        throw badRequest('Artist name is required', 'MISSING_ARTIST_NAME');
      }
      if (!deps.artistProfileService) {
        throw badRequest('Artist profiles service unavailable', 'SERVICE_UNAVAILABLE');
      }
      const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';
      const browseId = req.query.browseId?.trim() || null;
      return deps.artistProfileService.getArtistProfile(name, forceRefresh, browseId);
    },
  );

  app.post('/api/discovery/daily-mix/play', async (req) => {
    const body = parseOrThrow(PlayDailyMixBodySchema, req.body ?? {});
    const mix = await deps.discoveryService.getDailyMix(false);
    if (mix.tracks.length === 0) {
      throw badRequest(
        'Daily Mix is empty — play or favorite a few tracks first.',
        'DAILY_MIX_EMPTY',
      );
    }

    const res = deps.controller.playTracks({
      tracks: mix.tracks,
      mode: body.mode ?? 'now',
    });

    return {
      player: res.player,
      queue: res.queue,
      addedCount: res.addedCount,
      dailyMix: mix,
    };
  });
}
