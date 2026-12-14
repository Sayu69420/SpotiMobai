import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { createDbClient } from '../src/db/client.js';
import { FavoritesRepository } from '../src/db/repositories/favoritesRepo.js';
import { HistoryRepository } from '../src/db/repositories/historyRepo.js';
import { PlaylistsRepository } from '../src/db/repositories/playlistsRepo.js';
import { registerLibraryRoutes } from '../src/bridge/routes/library.js';
import type { PlayerController } from '../src/audio/playerController.js';
import type { DiscoveryService } from '../src/services/discoveryService.js';

describe('Upgrade API routes (DELETE /api/history)', () => {
  it('clears listening_history, invalidates discovery cache, and notifies listeners', async () => {
    const dbClient = createDbClient(':memory:');
    const historyRepo = new HistoryRepository(dbClient);
    const favoritesRepo = new FavoritesRepository(dbClient);
    const playlistsRepo = new PlaylistsRepository(dbClient);

    historyRepo.recordPlay('guild-1', {
      encoded: 'enc-1',
      identifier: 'track-1',
      title: 'Test Track 1',
      author: 'Artist 1',
      durationMs: 180_000,
      isStream: false,
      isSeekable: true,
      uri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      artworkUrl: null,
      source: 'youtube',
      isrc: null,
      localPath: null,
      requester: null,
    });
    historyRepo.recordPlay('guild-1', {
      encoded: 'enc-2',
      identifier: 'track-2',
      title: 'Test Track 2',
      author: 'Artist 2',
      durationMs: 200_000,
      isStream: false,
      isSeekable: true,
      uri: 'https://www.youtube.com/watch?v=oHg5SJYRHA0',
      artworkUrl: null,
      source: 'youtube',
      isrc: null,
      localPath: null,
      requester: null,
    });

    assert.equal(historyRepo.listRecent({ limit: 10, unique: false }).length, 2);

    let discoveryCleared = false;
    let notifiedKind: string | null = null;
    const mockController = {
      notifyLibraryUpdated(kind: string) {
        notifiedKind = kind;
      },
    } as unknown as PlayerController;
    const mockDiscovery = {
      clearCache() {
        discoveryCleared = true;
      },
    } as unknown as DiscoveryService;

    const app = Fastify({ logger: false });
    registerLibraryRoutes(app, {
      controller: mockController,
      historyRepo,
      favoritesRepo,
      playlistsRepo,
      discoveryService: mockDiscovery,
    });

    const delRes = await app.inject({ method: 'DELETE', url: '/api/history' });
    assert.equal(delRes.statusCode, 200);
    assert.deepEqual(delRes.json(), { cleared: true, deletedCount: 2 });
    assert.equal(discoveryCleared, true);
    assert.equal(notifiedKind, 'history');
    assert.equal(historyRepo.listRecent({ limit: 10, unique: false }).length, 0);

    await app.close();
    dbClient.close();
  });
});
