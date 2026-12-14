import type { FastifyInstance } from 'fastify';
import {
  PatchCacheConfigRequestSchema,
  type CachedTracksResponse,
  type MediaCacheStats,
} from '@kaijin-re-zero/shared';
import type { CacheRepository } from '../../db/repositories/cacheRepo.js';
import type { LocalMusicService } from '../../services/localMusicService.js';
import type { MediaCacheService } from '../../services/mediaCacheService.js';
import { parseOrThrow } from '../auth.js';

export function registerCacheRoutes(
  app: FastifyInstance,
  deps: {
    mediaCacheService: MediaCacheService;
    localMusicService: LocalMusicService;
    cacheRepo?: CacheRepository;
  },
): void {
  app.get('/api/cache/stats', async (): Promise<MediaCacheStats> => {
    return deps.mediaCacheService.getStats(deps.localMusicService, deps.cacheRepo);
  });

  app.get('/api/cache/tracks', async (): Promise<CachedTracksResponse> => {
    const tracks = await deps.mediaCacheService.listCachedTracks();
    return { tracks };
  });

  app.patch('/api/cache/config', async (req): Promise<MediaCacheStats> => {
    const body = parseOrThrow(PatchCacheConfigRequestSchema, req.body ?? {});
    await deps.mediaCacheService.setMaxSizeGb(body.maxCacheSizeGb);
    return deps.mediaCacheService.getStats(deps.localMusicService, deps.cacheRepo);
  });

  app.delete('/api/cache', async (): Promise<MediaCacheStats> => {
    await deps.mediaCacheService.clearAll(deps.cacheRepo);
    return deps.mediaCacheService.getStats(deps.localMusicService, deps.cacheRepo);
  });
}
