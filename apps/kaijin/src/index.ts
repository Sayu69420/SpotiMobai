import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LOCAL_AUDIO_EXTS } from '@kaijin-re-zero/shared';

// Ensure InnerTube IP signing and googlevideo fetches consistently use IPv4
dns.setDefaultResultOrder('ipv4first');

import { KaijinFilterManager } from './audio/filterManager.js';
import { LavalinkRestClient } from './audio/lavalinkRestClient.js';
import { PlayerController } from './audio/playerController.js';
import { KaijinBridgeServer } from './bridge/server.js';
import {
  loadConfig,
  type KaijinConfig,
  type KaijinConfigOverrides,
} from './config.js';
import { createDbClient, type DbClient } from './db/client.js';
import { CacheRepository } from './db/repositories/cacheRepo.js';
import { EqRepository } from './db/repositories/eqRepo.js';
import { FavoritesRepository } from './db/repositories/favoritesRepo.js';
import { HistoryRepository } from './db/repositories/historyRepo.js';
import { PlaylistsRepository } from './db/repositories/playlistsRepo.js';
import { SessionRepository } from './db/repositories/sessionRepo.js';
import { SettingsRepository } from './db/repositories/settingsRepo.js';
import { seedDatabase } from './db/seed.js';
import { ArtistProfileService } from './services/artistProfileService.js';
import { DiagnosticsService } from './services/diagnosticsService.js';
import { DiscoveryService } from './services/discoveryService.js';
import { LanRemoteService } from './services/lanRemoteService.js';
import { LocalMusicService } from './services/localMusicService.js';
import { LyricsService } from './services/lyricsService.js';
import { MediaCacheService } from './services/mediaCacheService.js';
import { createLogger } from './utils/logger.js';
import { acquireProcessLock, releaseProcessLock } from './utils/processLock.js';

const log = createLogger('bootstrap');
const LOCAL_AUDIO_EXT_SET = new Set<string>(LOCAL_AUDIO_EXTS);

function directoryHasAudioFiles(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) return false;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (directoryHasAudioFiles(full)) return true;
      } else if (entry.isFile()) {
        if (LOCAL_AUDIO_EXT_SET.has(path.extname(entry.name).toLowerCase())) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export interface KaijinRuntime {
  config: KaijinConfig;
  dbClient: DbClient;
  lavalink: LavalinkRestClient;
  controller: PlayerController;
  bridgeServer: KaijinBridgeServer;
  localMusicService: LocalMusicService;
  lyricsService: LyricsService;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

export function createKaijinRuntime(
  overrides: KaijinConfigOverrides = {},
): KaijinRuntime {
  const config = loadConfig(overrides);

  if (config.bridgeTokenGenerated) {
    log.warn(
      'BRIDGE_TOKEN is not set in .env — generated an ephemeral token for this session. Run `npm run setup` to persist one.',
    );
  }

  // 1. SQLite + Drizzle + Migrations + Seed
  const dbClient = createDbClient(config.dbPath);
  seedDatabase(dbClient, config);

  const historyRepo = new HistoryRepository(dbClient);
  const favoritesRepo = new FavoritesRepository(dbClient);
  const playlistsRepo = new PlaylistsRepository(dbClient);
  const eqRepo = new EqRepository(dbClient);
  const settingsRepo = new SettingsRepository(dbClient);
  const cacheRepo = new CacheRepository(dbClient);
  const sessionRepo = new SessionRepository(dbClient);

  const persistedMusicDir =
    overrides.musicDir === undefined ? settingsRepo.getAppSetting('music_dir') : null;
  const legacyScratchMusicDir = path.resolve(config.repoRoot, 'music');
  let effectiveMusicDir = config.musicDir;
  if (persistedMusicDir) {
    const isLegacyScratch =
      path.resolve(persistedMusicDir).toLowerCase() === legacyScratchMusicDir.toLowerCase();
    if (isLegacyScratch && !directoryHasAudioFiles(persistedMusicDir)) {
      log.info(
        `Migrating empty legacy music_dir (${persistedMusicDir}) to ${config.musicDir}`,
      );
      settingsRepo.setAppSetting('music_dir', config.musicDir);
      effectiveMusicDir = config.musicDir;
    } else {
      effectiveMusicDir = persistedMusicDir;
    }
  }

  // 2. Services
  const localMusicService = new LocalMusicService(effectiveMusicDir, config.lavalinkMode);
  const lyricsService = new LyricsService(cacheRepo);
  const mediaCacheService = new MediaCacheService(config.cacheDir, settingsRepo);

  // 3. Standalone Lavalink v4 REST Client & Controller
  const lavalink = new LavalinkRestClient(config);
  const filterManager = new KaijinFilterManager(settingsRepo, eqRepo);

  const controller = new PlayerController({
    config,
    lavalink,
    filterManager,
    historyRepo,
    favoritesRepo,
    playlistsRepo,
    eqRepo,
    settingsRepo,
    localMusicService,
    cacheRepo,
  });

  const discoveryService = new DiscoveryService(
    dbClient,
    controller,
    historyRepo,
    favoritesRepo,
  );
  const artistProfileService = new ArtistProfileService(dbClient, localMusicService);
  const diagnosticsService = new DiagnosticsService(controller, cacheRepo);
  const lanRemoteService = new LanRemoteService(config, controller, discoveryService);
  controller.setLanRemoteToggleHandler(async (enabled) => {
    await lanRemoteService.setEnabled(enabled);
  });

  // 4. Local Authenticated Bridge (Fastify + Socket.io)
  const bridgeServer = new KaijinBridgeServer({
    config,
    controller,
    historyRepo,
    favoritesRepo,
    playlistsRepo,
    eqRepo,
    cacheRepo,
    sessionRepo,
    localMusicService,
    lyricsService,
    mediaCacheService,
    discoveryService,
    artistProfileService,
    diagnosticsService,
    lanRemoteService,
  });

  const lockPath =
    config.dbPath === ':memory:'
      ? null
      : path.join(path.dirname(config.dbPath), 'kaijin.lock');
  let lockAcquired = false;
  let stopped = false;

  return {
    config,
    dbClient,
    lavalink,
    controller,
    bridgeServer,
    localMusicService,
    lyricsService,

    async start() {
      if (lockPath) {
        acquireProcessLock(lockPath);
        lockAcquired = true;
      }
      await localMusicService.rescan();
      lavalink.startHealthLoop();
      const address = await bridgeServer.start();
      return address;
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      log.info('Shutting down Spotibai backend...');
      controller.shutdown();
      lavalink.stop();
      await lanRemoteService.shutdown();
      await bridgeServer.close();
      dbClient.close();
      if (lockAcquired && lockPath) {
        releaseProcessLock(lockPath);
        lockAcquired = false;
      }
      log.info('Spotibai backend shutdown complete');
    },
  };
}

function isDirectEntrypoint(): boolean {
  if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
    return true;
  }
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return Boolean(import.meta?.url && import.meta.url === pathToFileURL(path.resolve(entry)).href);
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  const runtime = createKaijinRuntime();

  const handleSignal = (signal: string) => {
    log.info(`Received ${signal}`);
    void runtime
      .stop()
      .then(() => process.exit(0))
      .catch((err) => {
        log.error('Error during shutdown:', err);
        process.exit(1);
      });
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  runtime
    .start()
    .then(({ host, port }) => {
      log.info(
        `Spotibai backend ready | Bridge: http://${host}:${port} | Lavalink: http://${runtime.config.lavalinkHost}:${runtime.config.lavalinkPort}`,
      );
    })
    .catch((err) => {
      log.error('Fatal backend startup error:', err);
      void runtime.stop().finally(() => process.exit(1));
    });
}
