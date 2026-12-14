import type { FastifyInstance } from 'fastify';
import {
  AddPlaylistTracksRequestSchema,
  CreatePlaylistRequestSchema,
  FavoriteToggleRequestSchema,
  HistoryQuerySchema,
  ImportPlaylistRequestSchema,
  ListeningCommitRequestSchema,
  PlayPlaylistRequestSchema,
  RecordHistoryBodySchema,
  ReorderPlaylistTracksRequestSchema,
  StatsQuerySchema,
  UpdatePlaylistRequestSchema,
  type ClearHistoryResponse,
  type DeleteResponse,
  type FavoriteToggleResponse,
  type FavoritesResponse,
  type HistoryResponse,
  type PlaylistsResponse,
} from '@kaijin-re-zero/shared';
import type { PlayerController } from '../../audio/playerController.js';
import type { FavoritesRepository } from '../../db/repositories/favoritesRepo.js';
import type { HistoryRepository } from '../../db/repositories/historyRepo.js';
import type { PlaylistsRepository } from '../../db/repositories/playlistsRepo.js';
import type { DiscoveryService } from '../../services/discoveryService.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { parseOrThrow } from '../auth.js';

export function registerLibraryRoutes(
  app: FastifyInstance,
  deps: {
    controller: PlayerController;
    historyRepo: HistoryRepository;
    favoritesRepo: FavoritesRepository;
    playlistsRepo: PlaylistsRepository;
    discoveryService?: DiscoveryService;
  },
): void {
  // --- History & Stats ---

  app.get('/api/history', async (req): Promise<HistoryResponse> => {
    const query = parseOrThrow(HistoryQuerySchema, req.query ?? {});
    return {
      items: deps.historyRepo.listRecent({
        limit: query.limit ?? 30,
        unique: query.unique ?? true,
      }),
    };
  });

  app.delete('/api/history', async (): Promise<ClearHistoryResponse> => {
    const deletedCount = deps.historyRepo.clearAll();
    deps.discoveryService?.clearCache();
    deps.controller.notifyLibraryUpdated('history');
    return { cleared: true, deletedCount };
  });

  app.get('/api/stats', async (req) => {
    const query = parseOrThrow(StatsQuerySchema, req.query ?? {});
    return deps.historyRepo.getStats(query.topLimit ?? 10);
  });

  app.post('/api/history/commit', async (req) => {
    const body = parseOrThrow(ListeningCommitRequestSchema, req.body ?? {});
    const id = deps.historyRepo.commitListeningSession(body);
    deps.controller.notifyLibraryUpdated('history');
    return { id, ok: true };
  });

  app.post('/api/library/history/record', async (req) => {
    const body = parseOrThrow(RecordHistoryBodySchema, req.body ?? {});
    const requesterOrigin = body.origin === 'autoplay' ? 'autoplay' : 're-zero';
    const track = {
      ...body.track,
      requester: body.track.requester ?? {
        id: 're-zero-local',
        username: 'Spotibai',
        displayName: 'Spotibai',
        avatarUrl: null,
        origin: requesterOrigin,
      },
    };
    const id = deps.historyRepo.recordPlay(null, track);
    deps.controller.notifyLibraryUpdated('history');
    return { id, recorded: true };
  });

  // --- Favorites ---

  app.get('/api/favorites', async (): Promise<FavoritesResponse> => {
    return {
      items: deps.favoritesRepo.list(),
    };
  });

  app.post('/api/favorites/toggle', async (req): Promise<FavoriteToggleResponse> => {
    const body = parseOrThrow(FavoriteToggleRequestSchema, req.body ?? {});
    return deps.controller.toggleFavoriteTrack(body.track);
  });

  // --- Playlists ---

  app.get('/api/playlists', async (): Promise<PlaylistsResponse> => {
    return {
      playlists: deps.playlistsRepo.listSummaries(),
    };
  });

  app.post('/api/playlists', async (req) => {
    const body = parseOrThrow(CreatePlaylistRequestSchema, req.body ?? {});
    const created = deps.playlistsRepo.create({
      name: body.name,
      description: body.description ?? null,
    });
    deps.controller.notifyLibraryUpdated('playlists');
    return created;
  });

  app.post('/api/playlists/import', async (req) => {
    const body = parseOrThrow(ImportPlaylistRequestSchema, req.body ?? {});
    return deps.controller.importPlaylist(body.url, body.name);
  });

  app.get<{ Params: { id: string } }>('/api/playlists/:id', async (req) => {
    const pl = deps.playlistsRepo.getById(req.params.id);
    if (!pl) {
      throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
    }
    return pl;
  });

  app.patch<{ Params: { id: string } }>('/api/playlists/:id', async (req) => {
    const body = parseOrThrow(UpdatePlaylistRequestSchema, req.body ?? {});
    const updated = deps.playlistsRepo.update(req.params.id, {
      name: body.name,
      description: body.description,
    });
    if (!updated) {
      throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
    }
    deps.controller.notifyLibraryUpdated('playlists');
    return updated;
  });

  app.delete<{ Params: { id: string } }>(
    '/api/playlists/:id',
    async (req): Promise<DeleteResponse> => {
      const deleted = deps.playlistsRepo.delete(req.params.id);
      if (!deleted) {
        throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
      }
      deps.controller.notifyLibraryUpdated('playlists');
      return { deleted: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/playlists/:id/tracks',
    async (req) => {
      const body = parseOrThrow(AddPlaylistTracksRequestSchema, req.body ?? {});
      const tracks = body.tracks ?? (body.track ? [body.track] : []);
      if (tracks.length === 0) {
        throw badRequest('Provide track or tracks to add', 'MISSING_TRACKS');
      }
      const updated = deps.playlistsRepo.addTracks(req.params.id, tracks);
      if (!updated) {
        throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
      }
      deps.controller.notifyLibraryUpdated('playlists');
      return updated;
    },
  );

  app.patch<{ Params: { id: string } }>(
    '/api/playlists/:id/tracks/reorder',
    async (req) => {
      const body = parseOrThrow(ReorderPlaylistTracksRequestSchema, req.body ?? {});
      const updated = deps.playlistsRepo.reorderTrack(
        req.params.id,
        body.fromIndex,
        body.toIndex,
      );
      if (!updated) {
        throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
      }
      deps.controller.notifyLibraryUpdated('playlists');
      return updated;
    },
  );

  app.delete<{ Params: { id: string; entryId: string } }>(
    '/api/playlists/:id/tracks/:entryId',
    async (req) => {
      const updated = deps.playlistsRepo.removeTrack(req.params.id, req.params.entryId);
      if (!updated) {
        throw notFound('Playlist or track entry not found', 'PLAYLIST_TRACK_NOT_FOUND');
      }
      deps.controller.notifyLibraryUpdated('playlists');
      return updated;
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/playlists/:id/play',
    async (req) => {
      const body = parseOrThrow(PlayPlaylistRequestSchema, req.body ?? {});
      const pl = deps.playlistsRepo.getById(req.params.id);
      if (!pl) {
        throw notFound('Playlist not found', 'PLAYLIST_NOT_FOUND');
      }
      const tracks = body.shuffle
        ? [...pl.tracks].sort(() => Math.random() - 0.5)
        : pl.tracks;
      const res = deps.controller.playTracks({
        tracks,
        mode: body.mode === 'append' ? 'end' : 'now',
      });
      return {
        player: res.player,
        queue: res.queue,
      };
    },
  );
}
