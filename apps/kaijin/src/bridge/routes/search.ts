import type { FastifyInstance } from 'fastify';
import {
  LocalFilesQuerySchema,
  SearchQuerySchema,
  type LocalFilesResponse,
  type LocalRescanResponse,
} from '@kaijin-re-zero/shared';
import type { PlayerController } from '../../audio/playerController.js';
import type { LocalMusicService } from '../../services/localMusicService.js';
import { notFound } from '../../utils/errors.js';
import { parseOrThrow } from '../auth.js';

export function registerSearchRoutes(
  app: FastifyInstance,
  deps: { controller: PlayerController; localMusicService: LocalMusicService },
): void {
  app.get('/api/search', async (req) => {
    const query = parseOrThrow(SearchQuerySchema, req.query ?? {});
    return deps.controller.search(query.q, query.source, query.limit ?? 15);
  });

  app.get<{ Querystring: { q?: string; limit?: string } }>(
    '/api/search/instant',
    async (req) => {
      const q = (req.query?.q ?? '').trim();
      const parsedLimit = req.query?.limit ? Number.parseInt(req.query.limit, 10) : 12;
      const limit = Number.isFinite(parsedLimit) ? parsedLimit : 12;
      return {
        tracks: deps.controller.searchInstantLocal(q, limit),
      };
    },
  );

  app.get('/api/local/files', async (req): Promise<LocalFilesResponse> => {
    const query = parseOrThrow(LocalFilesQuerySchema, req.query ?? {});
    return {
      files: deps.localMusicService.listFiles(query.q),
      musicDir: deps.localMusicService.getMusicDir(),
    };
  });

  app.post('/api/local/rescan', async (): Promise<LocalRescanResponse> => {
    const files = await deps.localMusicService.rescan();
    deps.controller.notifyLibraryUpdated('local');
    return {
      count: files.length,
      files,
    };
  });

  app.get<{ Params: { fileId: string } }>(
    '/api/local/artwork/:fileId',
    async (req, reply) => {
      const artwork = deps.localMusicService.getArtwork(req.params.fileId);
      if (!artwork) {
        throw notFound('No embedded artwork found for this file', 'ARTWORK_NOT_FOUND');
      }
      reply
        .header('Content-Type', artwork.mimeType)
        .header('Cache-Control', 'public, max-age=86400');
      return reply.send(artwork.buffer);
    },
  );
}
