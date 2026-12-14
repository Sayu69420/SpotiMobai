import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import Fastify from 'fastify';
import type { AudioSourceService } from '../src/audio/audioSourceService.js';
import { parseHlsPlaylist } from '../src/audio/hlsAssembler.js';
import type { ResolvedAudioStream } from '../src/audio/types.js';
import { registerAudioStreamRoutes } from '../src/bridge/routes/audioStream.js';
import type { LocalMusicService } from '../src/services/localMusicService.js';
import { MediaCacheService } from '../src/services/mediaCacheService.js';

describe('HLS playlist parser & HTTP 206 Range SoundCloud proxy', () => {
  it('parses media playlists with #EXT-X-MAP init segment and summed #EXTINF duration', () => {
    const m3u8 = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:10',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:10.007800,',
      'data000.m4s',
      '#EXTINF:10.007800,',
      'data001.m4s',
      '#EXTINF:9.984580,',
      'data002.m4s',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const parsed = parseHlsPlaylist(m3u8, 'https://cdn.example.com/track/playlist.m3u8');
    assert.equal(parsed.kind, 'media');
    if (parsed.kind !== 'media') return;
    assert.equal(parsed.initUrl, 'https://cdn.example.com/track/init.mp4');
    assert.deepEqual(parsed.segmentUrls, [
      'https://cdn.example.com/track/data000.m4s',
      'https://cdn.example.com/track/data001.m4s',
      'https://cdn.example.com/track/data002.m4s',
    ]);
    assert.ok(Math.abs(parsed.totalDurationSec - 30.00018) < 0.001);
  });

  it('parses master playlists ordered by highest BANDWIDTH first', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=96000',
      'aac_96k/playlist.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=160000',
      'aac_160k/playlist.m3u8',
    ].join('\n');

    const parsed = parseHlsPlaylist(master, 'https://cdn.example.com/master.m3u8');
    assert.equal(parsed.kind, 'master');
    if (parsed.kind !== 'master') return;
    assert.deepEqual(parsed.variantUrls, [
      'https://cdn.example.com/aac_160k/playlist.m3u8',
      'https://cdn.example.com/aac_96k/playlist.m3u8',
    ]);
  });

  describe('/api/audio/stream HLS assembly, Range 206, deduplication, caching, and 403 recovery', () => {
    const initBytes = Buffer.from('INIT_MP4_HEADER_BYTES_0123456789');
    const seg0Bytes = Buffer.from('SEGMENT_ZERO_AUDIO_PAYLOAD_AAAAA');
    const seg1Bytes = Buffer.from('SEGMENT_ONE_AUDIO_PAYLOAD_BBBBBB');
    const seg2Bytes = Buffer.from('SEGMENT_TWO_AUDIO_PAYLOAD_CCCCCC');
    const expectedFull = Buffer.concat([initBytes, seg0Bytes, seg1Bytes, seg2Bytes]);

    let upstreamServer: http.Server;
    let upstreamBaseUrl = '';
    let bridgeUrl = '';
    let fastify: ReturnType<typeof Fastify>;
    let tempCacheDir = '';
    let mediaCache: MediaCacheService;

    const hitCounts = new Map<string, number>();
    let failFirstPlaylistWith403 = false;
    let handleFailureCalls = 0;

    before(async () => {
      tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-hls-test-'));
      mediaCache = new MediaCacheService(tempCacheDir);

      upstreamServer = http.createServer((req, res) => {
        const urlPath = req.url || '/';
        hitCounts.set(urlPath, (hitCounts.get(urlPath) ?? 0) + 1);

        if (urlPath === '/expired.m3u8' && failFirstPlaylistWith403) {
          res.writeHead(403);
          res.end('Expired CloudFront signature');
          return;
        }

        if (urlPath === '/playlist.m3u8' || urlPath === '/fresh.m3u8') {
          const body = [
            '#EXTM3U',
            '#EXT-X-VERSION:7',
            '#EXT-X-MAP:URI="/init.mp4"',
            '#EXTINF:10.000,',
            '/seg0.m4s',
            '#EXTINF:10.000,',
            '/seg1.m4s',
            '#EXTINF:10.000,',
            '/seg2.m4s',
            '#EXT-X-ENDLIST',
          ].join('\n');
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
          res.end(body);
          return;
        }

        if (urlPath === '/init.mp4') {
          res.writeHead(200, { 'Content-Type': 'audio/mp4' });
          res.end(initBytes);
          return;
        }
        if (urlPath === '/seg0.m4s') {
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'audio/mp4' });
            res.end(seg0Bytes);
          }, 30);
          return;
        }
        if (urlPath === '/seg1.m4s') {
          res.writeHead(200, { 'Content-Type': 'audio/mp4' });
          res.end(seg1Bytes);
          return;
        }
        if (urlPath === '/seg2.m4s') {
          res.writeHead(200, { 'Content-Type': 'audio/mp4' });
          res.end(seg2Bytes);
          return;
        }

        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
      const upstreamAddr = upstreamServer.address() as AddressInfo;
      upstreamBaseUrl = `http://127.0.0.1:${upstreamAddr.port}`;

      const makeResolved = (playlistPath: string): ResolvedAudioStream => ({
        url: `${upstreamBaseUrl}${playlistPath}`,
        userAgent: 'Spotibai-Test',
        contentType: 'audio/mp4',
        codec: 'AAC',
        bitrateKbps: 160,
        sampleRate: 44100,
        loudnessDb: null,
        clientName: 'SOUNDCLOUD_HLS',
        sourceProvider: 'soundcloud',
        isHls: true,
        expiresAt: Date.now() + 60_000,
      });

      const fakeAudioSourceService = {
        resolveStream: async (track: { identifier?: string }) => {
          if (track.identifier === 'sc:403test' && failFirstPlaylistWith403) {
            return makeResolved('/expired.m3u8');
          }
          return makeResolved('/playlist.m3u8');
        },
        handleStreamHttpFailure: async () => {
          handleFailureCalls += 1;
          return makeResolved('/fresh.m3u8');
        },
        evictStream: () => undefined,
        preResolve: () => undefined,
      } as unknown as AudioSourceService;

      const fakeLocalMusic = {
        findByIdentifier: () => null,
        getMusicDir: () => tempCacheDir,
      } as unknown as LocalMusicService;

      fastify = Fastify({ logger: false });
      registerAudioStreamRoutes(fastify, {
        localMusicService: fakeLocalMusic,
        audioSourceService: fakeAudioSourceService,
        mediaCacheService: mediaCache,
      });
      await fastify.listen({ host: '127.0.0.1', port: 0 });
      const addr = fastify.server.address() as AddressInfo;
      bridgeUrl = `http://127.0.0.1:${addr.port}`;
    });

    after(async () => {
      await fastify?.close().catch(() => undefined);
      await new Promise<void>((resolve) => upstreamServer?.close(() => resolve()));
      fs.rmSync(tempCacheDir, { recursive: true, force: true });
    });

    it('serves Accept-Ranges: bytes, exact Content-Length, HTTP 206 slices across segment boundaries, and deduplicates concurrent Range requests', async () => {
      hitCounts.clear();
      const url = `${bridgeUrl}/api/audio/stream?identifier=sc:1001&source=soundcloud`;

      // Fire 2 simultaneous Range requests like Chromium <audio> does
      const [r1, r2] = await Promise.all([
        fetch(url, { headers: { Range: 'bytes=0-15' } }),
        fetch(url, { headers: { Range: `bytes=${initBytes.length - 4}-${initBytes.length + seg0Bytes.length + 3}` } }),
      ]);

      assert.equal(r1.status, 206);
      assert.equal(r1.headers.get('accept-ranges'), 'bytes');
      assert.equal(r1.headers.get('content-range'), `bytes 0-15/${expectedFull.length}`);
      assert.equal(r1.headers.get('content-length'), '16');
      assert.deepEqual(Buffer.from(await r1.arrayBuffer()), expectedFull.subarray(0, 16));

      assert.equal(r2.status, 206);
      const start2 = initBytes.length - 4;
      const end2 = initBytes.length + seg0Bytes.length + 3;
      assert.equal(r2.headers.get('content-range'), `bytes ${start2}-${end2}/${expectedFull.length}`);
      assert.deepEqual(Buffer.from(await r2.arrayBuffer()), expectedFull.subarray(start2, end2 + 1));

      // Deduplicated: each upstream segment was fetched exactly once despite 2 concurrent requests
      assert.equal(hitCounts.get('/playlist.m3u8'), 1);
      assert.equal(hitCounts.get('/init.mp4'), 1);
      assert.equal(hitCounts.get('/seg0.m4s'), 1);
      assert.equal(hitCounts.get('/seg1.m4s'), 1);
      assert.equal(hitCounts.get('/seg2.m4s'), 1);

      // Full 200 OK request returns exact full payload
      const fullRes = await fetch(url);
      assert.equal(fullRes.status, 200);
      assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(fullRes.headers.get('content-length'), String(expectedFull.length));
      assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), expectedFull);

      // Wait briefly for async disk cache persistence, then verify X-Cache: HIT with 0 new upstream fetches
      await new Promise((r) => setTimeout(r, 80));
      const cachedRes = await fetch(url, { headers: { Range: 'bytes=0-7' } });
      assert.equal(cachedRes.status, 206);
      assert.equal(cachedRes.headers.get('x-cache'), 'HIT');
      assert.deepEqual(Buffer.from(await cachedRes.arrayBuffer()), expectedFull.subarray(0, 8));
      assert.equal(hitCounts.get('/seg0.m4s'), 1);
    });

    it('recovers automatically when an HLS playlist URL returns HTTP 403', async () => {
      failFirstPlaylistWith403 = true;
      handleFailureCalls = 0;

      const url = `${bridgeUrl}/api/audio/stream?identifier=sc:403test&source=soundcloud`;
      const res = await fetch(url, { headers: { Range: 'bytes=0-31' } });
      assert.equal(res.status, 206);
      assert.equal(handleFailureCalls, 1);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), expectedFull.subarray(0, 32));
    });
  });
});
