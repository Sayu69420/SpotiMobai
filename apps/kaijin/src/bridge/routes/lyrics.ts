import type { FastifyInstance } from 'fastify';
import { LyricsQuerySchema, type LyricsResponse } from '@kaijin-re-zero/shared';
import type { PlayerController } from '../../audio/playerController.js';
import type { LyricsService } from '../../services/lyricsService.js';
import { parseOrThrow } from '../auth.js';

export function registerLyricsRoutes(
  app: FastifyInstance,
  deps: { controller: PlayerController; lyricsService: LyricsService },
): void {
  app.get('/api/lyrics', async (req): Promise<LyricsResponse> => {
    const query = parseOrThrow(LyricsQuerySchema, req.query ?? {});

    if (query.title) {
      return deps.lyricsService.fetchLyrics({
        title: query.title,
        artist: query.artist,
        durationMs: query.durationMs,
      });
    }

    const state = deps.controller.getPlayerState();
    if (!state.currentTrack) {
      return null;
    }

    return deps.lyricsService.fetchLyrics({
      title: state.currentTrack.title,
      artist: state.currentTrack.author,
      durationMs: state.currentTrack.durationMs,
    });
  });
}
