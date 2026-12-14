import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AudioSourceService } from '../src/audio/audioSourceService.js';
import { KaijinFilterManager } from '../src/audio/filterManager.js';
import { PlayerController } from '../src/audio/playerController.js';
import { KaijinBridgeServer } from '../src/bridge/server.js';
import { loadConfig } from '../src/config.js';
import { createDbClient, type DbClient } from '../src/db/client.js';
import { CacheRepository } from '../src/db/repositories/cacheRepo.js';
import { EqRepository } from '../src/db/repositories/eqRepo.js';
import { FavoritesRepository } from '../src/db/repositories/favoritesRepo.js';
import { HistoryRepository } from '../src/db/repositories/historyRepo.js';
import { PlaylistsRepository } from '../src/db/repositories/playlistsRepo.js';
import { SettingsRepository } from '../src/db/repositories/settingsRepo.js';
import { seedDatabase } from '../src/db/seed.js';
import { createKaijinRuntime } from '../src/index.js';
import { DiagnosticsService } from '../src/services/diagnosticsService.js';
import { LocalMusicService } from '../src/services/localMusicService.js';
import { LyricsService } from '../src/services/lyricsService.js';

const TEST_BRIDGE_TOKEN = 'test_bridge_token_0123456789abcdef';
const TEST_PAYLOAD_SIZE = 4_500_000; // > 2 x 2 MiB chunks

describe('Audio Pipeline, Range Proxy & In-Process Multi-Source Bridge', () => {
  let dbClient: DbClient;
  let audioSourceService: AudioSourceService;
  let controller: PlayerController;
  let bridgeServer: KaijinBridgeServer;
  let bridgeBaseUrl: string;
  let localMusicService: LocalMusicService;
  let tempDir: string;

  let upstreamServer: http.Server;
  let upstreamBaseUrl: string;
  const payload = crypto.randomBytes(TEST_PAYLOAD_SIZE);

  let chunk2Faults = 0;
  let chunk3Faults = 0;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaijin-audio-test-'));
    fs.writeFileSync(path.join(tempDir, 'sample.flac'), Buffer.from('fLaC' + '0'.repeat(1020)));

    // Mock upstream HTTP server supporting 206 Range + mid-stream 403 & ECONNRESET
    upstreamServer = http.createServer((req, res) => {
      const reqUrl = req.url || '/';
      const rangeHeader = req.headers.range;

      const match = rangeHeader ? /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim()) : null;
      const start = match ? Number(match[1]) : 0;
      const end =
        match && match[2] ? Math.min(payload.length - 1, Number(match[2])) : payload.length - 1;

      if (reqUrl.startsWith('/flaky.webm')) {
        if (start === 2 * 1024 * 1024 && chunk2Faults === 0) {
          chunk2Faults += 1;
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('Forbidden (simulated expired URL)');
          return;
        }
        if (start === 4 * 1024 * 1024 && chunk3Faults === 0) {
          chunk3Faults += 1;
          req.socket.destroy();
          return;
        }
      }

      if (start >= payload.length || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
        res.end();
        return;
      }

      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'audio/webm',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': String(slice.length),
      });
      res.end(slice);
    });

    await new Promise<void>((resolve) => {
      upstreamServer.listen(0, '127.0.0.1', () => resolve());
    });
    const upAddr = upstreamServer.address() as AddressInfo;
    upstreamBaseUrl = `http://127.0.0.1:${upAddr.port}`;

    // Start Fastify bridge server on ephemeral port with in-memory SQLite
    const config = loadConfig({
      dbPath: ':memory:',
      musicDir: tempDir,
      userDataDir: tempDir,
      bridgeHost: '127.0.0.1',
      bridgePort: 0,
      bridgeToken: TEST_BRIDGE_TOKEN,
    });

    dbClient = createDbClient(':memory:');
    seedDatabase(dbClient, config);

    const historyRepo = new HistoryRepository(dbClient);
    const favoritesRepo = new FavoritesRepository(dbClient);
    const playlistsRepo = new PlaylistsRepository(dbClient);
    const eqRepo = new EqRepository(dbClient);
    const settingsRepo = new SettingsRepository(dbClient);
    const cacheRepo = new CacheRepository(dbClient);

    localMusicService = new LocalMusicService(tempDir);
    await localMusicService.rescan();
    const lyricsService = new LyricsService(cacheRepo);

    audioSourceService = new AudioSourceService({
      userDataDir: tempDir,
      resourcesDir: config.resourcesDir,
      repoRoot: config.repoRoot,
      dbClient,
      settingsRepo,
      localMusicService,
    });

    const filterManager = new KaijinFilterManager(settingsRepo, eqRepo);

    controller = new PlayerController({
      config,
      audioSourceService,
      filterManager,
      historyRepo,
      favoritesRepo,
      playlistsRepo,
      eqRepo,
      settingsRepo,
      localMusicService,
      cacheRepo,
    });

    const diagnosticsService = new DiagnosticsService(controller, cacheRepo);

    bridgeServer = new KaijinBridgeServer({
      config,
      controller,
      audioSourceService,
      historyRepo,
      favoritesRepo,
      playlistsRepo,
      eqRepo,
      cacheRepo,
      localMusicService,
      lyricsService,
      diagnosticsService,
    });

    const { host, port } = await bridgeServer.start();
    audioSourceService.setProxyPort(port);
    bridgeBaseUrl = `http://${host}:${port}`;
  });

  after(async () => {
    audioSourceService.shutdown();
    controller.shutdown();
    await bridgeServer.close();
    dbClient.close();
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('exposes AudioEngineStatus on /api/health and /api/sources/status with zero legacy external-server fields', async () => {
    const healthRes = await fetch(`${bridgeBaseUrl}/api/health`, {
      headers: { 'X-Kaijin-Token': TEST_BRIDGE_TOKEN },
    });
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(health.ok, true);
    assert.equal(health.service, 'kaijin');
    assert.equal(health.authenticated, true);
    assert.equal('lavalinkConnected' in health, false);
    assert.ok(health.audioEngine && typeof health.audioEngine === 'object');

    const statusRes = await fetch(`${bridgeBaseUrl}/api/sources/status`, {
      headers: { 'X-Kaijin-Token': TEST_BRIDGE_TOKEN },
    });
    assert.equal(statusRes.status, 200);
    const engineStatus = (await statusRes.json()) as {
      primaryEngine: string;
      proxyPort: number | null;
      spotifyMode: string;
      activeYtDlpProcesses: number;
    };
    assert.equal(engineStatus.primaryEngine, 'youtubei');
    assert.ok(engineStatus.proxyPort && engineStatus.proxyPort > 0);
    assert.equal(engineStatus.spotifyMode, 'public');
    assert.equal(engineStatus.activeYtDlpProcesses, 0);
  });

  it('stores optional Spotify credentials locally without ever returning the secret', async () => {
    const saveRes = await fetch(`${bridgeBaseUrl}/api/sources/spotify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kaijin-Token': TEST_BRIDGE_TOKEN,
      },
      body: JSON.stringify({
        clientId: 'test_spotify_client_id_1234',
        clientSecret: 'super_secret_do_not_leak_9876',
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedBody = await saveRes.text();
    assert.equal(savedBody.includes('super_secret_do_not_leak_9876'), false);
    const parsed = JSON.parse(savedBody) as { configured: boolean; mode: string; clientIdPreview: string | null };
    assert.equal(parsed.configured, true);
    assert.equal(parsed.mode, 'oauth');
    assert.ok(parsed.clientIdPreview?.startsWith('test'));

    const settingsRes = await fetch(`${bridgeBaseUrl}/api/settings`, {
      headers: { 'X-Kaijin-Token': TEST_BRIDGE_TOKEN },
    });
    assert.equal(settingsRes.status, 200);
    const settingsText = await settingsRes.text();
    assert.equal(settingsText.includes('super_secret_do_not_leak_9876'), false);
    const settings = JSON.parse(settingsText) as { spotifyConfigured: boolean };
    assert.equal(settings.spotifyConfigured, true);

    const clearRes = await fetch(`${bridgeBaseUrl}/api/sources/spotify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kaijin-Token': TEST_BRIDGE_TOKEN,
      },
      body: JSON.stringify({ clear: true }),
    });
    assert.equal(clearRes.status, 200);
    const cleared = (await clearRes.json()) as { configured: boolean; mode: string };
    assert.equal(cleared.configured, false);
    assert.equal(cleared.mode, 'public');
  });

  it('exposes Range in CORS allowedHeaders and audio metadata headers in exposedHeaders', async () => {
    const preflight = await fetch(`${bridgeBaseUrl}/api/audio/stream`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Range, X-Kaijin-Token',
      },
    });
    assert.equal(preflight.status, 204);
    const allowHeaders = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    assert.ok(allowHeaders.includes('range'));

    const ranged = await fetch(
      `${bridgeBaseUrl}/api/audio/stream?uri=${encodeURIComponent(`${upstreamBaseUrl}/clean.webm`)}`,
      {
        headers: {
          Origin: 'http://localhost:5173',
          'X-Kaijin-Token': TEST_BRIDGE_TOKEN,
          Range: 'bytes=0-1023',
        },
      },
    );
    assert.equal(ranged.status, 206);
    const exposed = (ranged.headers.get('access-control-expose-headers') ?? '').toLowerCase();
    for (const h of [
      'content-range',
      'content-length',
      'accept-ranges',
      'content-type',
      'x-audio-codec',
      'x-audio-bitrate',
      'x-audio-sample-rate',
      'x-audio-itag',
      'x-audio-loudness-db',
    ]) {
      assert.ok(exposed.includes(h), `Expected ${h} in Access-Control-Expose-Headers`);
    }
    await ranged.arrayBuffer();
  });

  it('serves HTTP 206 byte ranges with exact payload integrity and X-Audio-* headers', async () => {
    const start = 600_000;
    const end = 700_000;
    const res = await fetch(
      `${bridgeBaseUrl}/api/audio/stream?uri=${encodeURIComponent(`${upstreamBaseUrl}/clean.webm`)}`,
      {
        headers: {
          'X-Kaijin-Token': TEST_BRIDGE_TOKEN,
          Range: `bytes=${start}-${end}`,
        },
      },
    );

    assert.equal(res.status, 206);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${payload.length}`);
    assert.equal(res.headers.get('x-audio-codec'), 'Opus 48kHz');
    assert.equal(res.headers.get('x-audio-sample-rate'), '48000');

    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, end - start + 1);
    assert.equal(Buffer.compare(body, payload.subarray(start, end + 1)), 0);
  });

  it('recovers from mid-stream HTTP 403 and ECONNRESET across bounded chunks in 200 OK stream', async () => {
    chunk2Faults = 0;
    chunk3Faults = 0;

    const res = await fetch(
      `${bridgeBaseUrl}/api/audio/stream?uri=${encodeURIComponent(`${upstreamBaseUrl}/flaky.webm`)}`,
      {
        headers: {
          'X-Kaijin-Token': TEST_BRIDGE_TOKEN,
        },
      },
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-length'), String(payload.length));

    const received = Buffer.from(await res.arrayBuffer());
    assert.equal(chunk2Faults, 1);
    assert.equal(chunk3Faults, 1);
    assert.equal(received.length, payload.length);
    assert.equal(Buffer.compare(received, payload), 0);
  });

  it('returns metadata from GET /api/audio/meta for both remote and local tracks', async () => {
    const remoteMetaRes = await fetch(
      `${bridgeBaseUrl}/api/audio/meta?uri=${encodeURIComponent(`${upstreamBaseUrl}/clean.webm`)}`,
      {
        headers: { 'X-Kaijin-Token': TEST_BRIDGE_TOKEN },
      },
    );
    assert.equal(remoteMetaRes.status, 200);
    const remoteMeta = (await remoteMetaRes.json()) as Record<string, unknown>;
    assert.equal(remoteMeta.codec, 'Opus 48kHz');
    assert.equal(remoteMeta.sampleRate, 48000);

    const localMetaRes = await fetch(
      `${bridgeBaseUrl}/api/audio/meta?localPath=${encodeURIComponent('sample.flac')}`,
      {
        headers: { 'X-Kaijin-Token': TEST_BRIDGE_TOKEN },
      },
    );
    assert.equal(localMetaRes.status, 200);
    const localMeta = (await localMetaRes.json()) as Record<string, unknown>;
    assert.equal(localMeta.codec, 'FLAC Lossless');
    assert.equal(localMeta.bitrateKbps, 1000);
    assert.equal(localMeta.contentLength, 1024);
  });

  it('records POST /api/diagnostics/client-event and exposes audioEngine in GET /api/diagnostics', async () => {
    const marker = `decode-fallback-marker-${Date.now()}`;
    const postRes = await fetch(`${bridgeBaseUrl}/api/diagnostics/client-event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kaijin-Token': TEST_BRIDGE_TOKEN,
      },
      body: JSON.stringify({
        stage: 'decode',
        level: 'warn',
        message: marker,
        playbackSessionId: 42,
        mediaErrorCode: 3,
        codec: 'Opus 48kHz',
        sampleRate: 48000,
        positionMs: 12345,
        trackId: 'yt:dQw4w9WgXcQ',
        attempt: 1,
      }),
    });
    assert.equal(postRes.status, 200);

    const diagRes = await fetch(`${bridgeBaseUrl}/api/diagnostics`, {
      headers: { 'X-Kaijin-Token': TEST_BRIDGE_TOKEN },
    });
    assert.equal(diagRes.status, 200);
    const snapshot = (await diagRes.json()) as {
      audioEngine: { primaryEngine: string; activeYtDlpProcesses: number };
      recentLogs: Array<{ scope: string; level: string; message: string }>;
    };
    assert.equal(snapshot.audioEngine.primaryEngine, 'youtubei');
    assert.equal('lavalinkConnected' in snapshot, false);
    const found = snapshot.recentLogs.find(
      (entry) =>
        entry.scope === 'client:audio-pipeline' &&
        entry.level === 'warn' &&
        entry.message.includes(marker),
    );
    assert.ok(found);
  });

  it('boots createKaijinRuntime in-process on ephemeral bridgePort: 0 and stops cleanly', async () => {
    const rtTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaijin-rt-ephemeral-'));
    const runtime = createKaijinRuntime({
      dbPath: ':memory:',
      userDataDir: rtTmp,
      musicDir: rtTmp,
      bridgePort: 0,
      bridgeToken: TEST_BRIDGE_TOKEN,
    });
    try {
      const addr = await runtime.start();
      assert.equal(addr.host, '127.0.0.1');
      assert.ok(addr.port > 0);
      assert.equal(runtime.audioSourceService.getStatus().proxyPort, addr.port);
    } finally {
      await runtime.stop();
      fs.rmSync(rtTmp, { recursive: true, force: true });
    }
  });
});
