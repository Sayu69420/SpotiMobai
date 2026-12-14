import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Track } from '@kaijin-re-zero/shared';
import { AudioSourceService } from '../src/audio/audioSourceService.js';
import { SoundCloudProvider } from '../src/audio/providers/soundcloudProvider.js';
import {
  scoreMirrorCandidate,
  SpotifyProvider,
} from '../src/audio/providers/spotifyProvider.js';
import { YoutubeProvider } from '../src/audio/providers/youtubeProvider.js';
import {
  computeSafeStreamExpiry,
  DEFAULT_STREAM_TTL_MS,
  STREAM_EXPIRE_SAFETY_BUFFER_MS,
  type ResolvedAudioStream,
} from '../src/audio/types.js';
import { YtDlpManager } from '../src/audio/ytDlpManager.js';
import { createDbClient } from '../src/db/client.js';
import { SettingsRepository } from '../src/db/repositories/settingsRepo.js';

function makeTrack(overrides: Partial<Track> & { identifier: string; title: string; author: string }): Track {
  return {
    encoded: '',
    durationMs: 213_000,
    isStream: false,
    isSeekable: true,
    uri: `https://music.youtube.com/watch?v=${overrides.identifier.replace(/^yt:/, '')}`,
    artworkUrl: null,
    source: 'ytmusic',
    isrc: null,
    album: null,
    artistBrowseId: null,
    localPath: null,
    requester: null,
    ...overrides,
  };
}

describe('AudioSourceService, Providers & yt-dlp Manager', () => {
  it('computes safe stream expiry strictly 15 minutes before upstream expire= timestamp', () => {
    const now = 1_750_000_000_000;
    const expireSec = Math.floor((now + 6 * 60 * 60 * 1000) / 1000); // +6 hours
    const url = `https://rr1---sn.googlevideo.com/videoplayback?itag=251&expire=${expireSec}&sig=abc`;

    const res = computeSafeStreamExpiry(url, now);
    assert.equal(res.upstreamExpiresAt, expireSec * 1000);
    assert.equal(res.expiresAt, expireSec * 1000 - STREAM_EXPIRE_SAFETY_BUFFER_MS);

    // Lowercase `expires=` (SoundCloud CloudFront)
    const scUrl = `https://playback.media-streaming.soundcloud.cloud/init.mp4?expires=${expireSec}`;
    const scRes = computeSafeStreamExpiry(scUrl, now);
    assert.equal(scRes.expiresAt, expireSec * 1000 - STREAM_EXPIRE_SAFETY_BUFFER_MS);

    // Missing expire falls back to DEFAULT_STREAM_TTL_MS
    const plain = computeSafeStreamExpiry('https://cdn.example.com/audio.webm', now);
    assert.equal(plain.upstreamExpiresAt, undefined);
    assert.equal(plain.expiresAt, now + DEFAULT_STREAM_TTL_MS);
  });

  it('fails over automatically to yt-dlp.exe on HTTP 403 and evicts stale stream cache', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaijin-failover-test-'));
    const fakeBin = path.join(tmpDir, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
    fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
    fs.writeFileSync(fakeBin, 'stub');

    try {
      let ytPrimaryCalls = 0;
      let ytDlpCalls = 0;
      const expireSec = Math.floor((Date.now() + 3_600_000) / 1000);

      const mockYtProvider = {
        isReady: () => true,
        init: async () => null,
        search: async () => [],
        resolveUrl: async () => ({ source: 'youtube', loadType: 'empty', playlistName: null, tracks: [] }),
        getArtist: async () => ({ browseId: null, imageUrl: null, bannerUrl: null, subscriberText: null, tracks: [], releases: [] }),
        getUpNext: async () => [],
        resolveAudioStream: async (): Promise<ResolvedAudioStream> => {
          ytPrimaryCalls += 1;
          return {
            url: `https://primary.example.com/audio.webm?expire=${expireSec}`,
            userAgent: 'TestUA',
            contentType: 'audio/webm',
            codec: 'Opus 48kHz',
            sampleRate: 48000,
            sourceProvider: 'youtubei',
            expiresAt: expireSec * 1000 - STREAM_EXPIRE_SAFETY_BUFFER_MS,
          };
        },
      } as unknown as YoutubeProvider;

      const ytDlp = new YtDlpManager({
        userDataDir: tmpDir,
        customExecutor: async (_bin, args) => {
          if (args.includes('--help')) return { stdout: '--js-runtimes', stderr: '' };
          if (args.includes('--version')) return { stdout: '2026.12.12\n', stderr: '' };
          ytDlpCalls += 1;
          return {
            stdout: JSON.stringify({
              url: `https://fallback.example.com/fresh.webm?expire=${expireSec}`,
              ext: 'webm',
              acodec: 'opus',
              abr: 160,
              asr: 48000,
              format_id: '251',
            }),
            stderr: '',
          };
        },
      });

      const service = new AudioSourceService({
        userDataDir: tmpDir,
        youtubeProvider: mockYtProvider,
        ytDlpManager: ytDlp,
      });

      // 1. Initial resolve hits primary youtubei.js provider and caches it in memory
      const first = await service.resolveStream('yt:dQw4w9WgXcQ');
      assert.equal(first.sourceProvider, 'youtubei');
      assert.equal(ytPrimaryCalls, 1);

      // 2. Second resolve returns cached URL with 0 extra calls
      const second = await service.resolveStream('yt:dQw4w9WgXcQ');
      assert.equal(second.url, first.url);
      assert.equal(ytPrimaryCalls, 1);

      // 3. Simulated upstream HTTP 403 triggers eviction + automatic yt-dlp failover
      const recovered = await service.handleStreamHttpFailure('yt:dQw4w9WgXcQ', 403);
      assert.equal(recovered.sourceProvider, 'yt-dlp');
      assert.ok(recovered.url.startsWith('https://fallback.example.com/fresh.webm'));
      assert.equal(ytDlpCalls, 1);

      service.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cancels in-flight resolves on AbortSignal and cancels stale preResolve on rapid skips', async () => {
    const abortSignalsSeen: AbortSignal[] = [];

    const mockYtProvider = {
      isReady: () => true,
      init: async () => null,
      search: async () => [],
      resolveAudioStream: async (
        videoId: string,
        _opts: unknown,
        signal?: AbortSignal,
      ): Promise<ResolvedAudioStream> => {
        if (signal) abortSignalsSeen.push(signal);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve({
              url: `https://example.com/${videoId}.webm`,
              userAgent: 'TestUA',
              contentType: 'audio/webm',
              sourceProvider: 'youtubei',
              expiresAt: Date.now() + 60_000,
            });
          }, 500);
          timer.unref();
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      },
    } as unknown as YoutubeProvider;

    const service = new AudioSourceService({ youtubeProvider: mockYtProvider });

    // 1. Caller AbortSignal immediately aborts resolveStream
    const ac = new AbortController();
    const pending = service.resolveStream('yt:11111111111', {}, ac.signal);
    setTimeout(() => ac.abort(new Error('user skipped')), 25);
    await assert.rejects(pending, { name: 'AbortError' });

    // 2. Rapid preResolve calls immediately cancel the previous preResolve signal
    service.preResolve(makeTrack({ identifier: 'yt:22222222222', title: 'Track 2', author: 'A' }));
    service.preResolve(makeTrack({ identifier: 'yt:33333333333', title: 'Track 3', author: 'B' }));
    assert.equal(abortSignalsSeen.length, 3);
    assert.equal(abortSignalsSeen[1]?.aborted, true, 'First preResolve should be aborted by second');
    assert.equal(abortSignalsSeen[2]?.aborted, false, 'Latest preResolve should remain active');

    service.shutdown();
    assert.equal(abortSignalsSeen[2]?.aborted, true, 'shutdown() must abort remaining preResolve');
    assert.equal(service.ytDlpManager.getActiveProcessCount(), 0);
  });

  it('returns fast YT Music results in All mode without blocking on slow/failing SoundCloud', async () => {
    const mockYtProvider = {
      isReady: () => true,
      init: async () => null,
      search: async () => [
        makeTrack({ identifier: 'yt:fast1234567', title: 'Fast Song', author: 'Fast Artist' }),
      ],
    } as unknown as YoutubeProvider;

    const slowScProvider = {
      isReady: () => true,
      search: async (_q: string, _lim: number, signal?: AbortSignal) =>
        new Promise<Track[]>((_resolve, reject) => {
          const t = setTimeout(() => reject(new Error('never')), 5000);
          t.unref();
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(signal.reason ?? new Error('timeout'));
            },
            { once: true },
          );
        }),
    } as unknown as SoundCloudProvider;

    const service = new AudioSourceService({
      youtubeProvider: mockYtProvider,
      soundcloudProvider: slowScProvider,
      allSearchTimeoutMs: 120,
    });

    const t0 = Date.now();
    const res = await service.search('daft punk', 'all', 10);
    const elapsed = Date.now() - t0;

    assert.equal(res.source, 'all');
    assert.equal(res.loadType, 'search');
    assert.equal(res.tracks.length, 1);
    assert.equal(res.tracks[0]?.identifier, 'yt:fast1234567');
    assert.ok(res.providerErrors?.soundcloud, 'Expected timed-out provider recorded in providerErrors');
    assert.ok(elapsed < 1000, `Expected bounded per-source timeout, took ${elapsed}ms`);

    service.shutdown();
  });

  it('scores Spotify -> YT Music mirrors accurately (ISRC first, duration proximity, version penalties) and caches in SQLite', async () => {
    const dbClient = createDbClient(':memory:');
    const settingsRepo = new SettingsRepository(dbClient);

    try {
      // 1. Pure mirror scorer tests
      const source = {
        title: 'Blinding Lights',
        artist: 'The Weeknd',
        durationMs: 200_000,
      };
      const officialCandidate = makeTrack({
        identifier: 'yt:4NRXx6U8ABQ',
        title: 'Blinding Lights',
        author: 'The Weeknd - Topic',
        durationMs: 201_000,
        source: 'ytmusic',
      });
      const slowedCandidate = makeTrack({
        identifier: 'yt:slowed12345',
        title: 'Blinding Lights (Slowed + Reverb)',
        author: 'Aesthetic Edits',
        durationMs: 245_000,
        source: 'youtube',
      });
      const liveCandidate = makeTrack({
        identifier: 'yt:live1234567',
        title: 'Blinding Lights (Live at Super Bowl)',
        author: 'The Weeknd',
        durationMs: 202_000,
        source: 'youtube',
      });

      const scoreOfficial = scoreMirrorCandidate(source, officialCandidate, 2);
      const scoreSlowed = scoreMirrorCandidate(source, slowedCandidate, 0);
      const scoreLive = scoreMirrorCandidate(source, liveCandidate, 0);

      assert.ok(scoreOfficial > scoreSlowed + 50, `Expected official (${scoreOfficial}) >> slowed (${scoreSlowed})`);
      assert.ok(scoreOfficial > scoreLive + 30, `Expected official (${scoreOfficial}) >> live (${scoreLive})`);

      // 2. Full resolveMirrorVideoId: ISRC first + SQLite spotify_mirror_cache hit on 2nd call
      const embedHtml = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            state: {
              data: {
                entity: {
                  type: 'track',
                  id: '0VjIjW4GlUZAMYd2vXMi3b',
                  name: 'Blinding Lights',
                  artists: [{ name: 'The Weeknd' }],
                  duration: 200040,
                  visualIdentity: { image: [{ url: 'https://i.scdn.co/image/cover.jpg', maxWidth: 640 }] },
                },
              },
            },
          },
        },
      })}</script></html>`;

      const spotifyProvider = new SpotifyProvider({
        dbClient,
        settingsRepo,
        fetchImpl: async () => new Response(embedHtml, { status: 200 }),
      });

      // Zero-config public URL resolve works with no credentials
      const urlRes = await spotifyProvider.resolveUrl(
        'https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b',
      );
      assert.equal(urlRes.loadType, 'track');
      assert.equal(urlRes.tracks[0]?.identifier, 'sp:0VjIjW4GlUZAMYd2vXMi3b');
      assert.equal(urlRes.tracks[0]?.author, 'The Weeknd');

      // Keyword search without OAuth signals needsSpotifyAuth: true
      const kwRes = await spotifyProvider.search('Blinding Lights');
      assert.equal(kwRes.needsSpotifyAuth, true);
      assert.equal(kwRes.tracks.length, 0);

      // Mirror resolution prefers ISRC search and caches into SQLite spotify_mirror_cache
      const queriesSeen: string[] = [];
      const firstMirror = await spotifyProvider.resolveMirrorVideoId(
        'sp:0VjIjW4GlUZAMYd2vXMi3b',
        async (q) => {
          queriesSeen.push(q);
          return [slowedCandidate, officialCandidate];
        },
        {
          trackHint: {
            title: 'Blinding Lights',
            author: 'The Weeknd',
            durationMs: 200_040,
            isrc: 'USUG11904206',
          },
        },
      );

      assert.ok(firstMirror);
      assert.equal(firstMirror.matchedBy, 'isrc');
      assert.equal(firstMirror.ytVideoId, '4NRXx6U8ABQ');
      assert.equal(queriesSeen[0], '"USUG11904206"');

      // Second lookup hits SQLite spotify_mirror_cache with 0 searches
      const secondMirror = await spotifyProvider.resolveMirrorVideoId(
        'sp:0VjIjW4GlUZAMYd2vXMi3b',
        async () => {
          throw new Error('Should not search YouTube when mirror cache hits');
        },
      );
      assert.ok(secondMirror);
      assert.equal(secondMirror.matchedBy, 'cache');
      assert.equal(secondMirror.ytVideoId, '4NRXx6U8ABQ');
    } finally {
      dbClient.close();
    }
  });

  it('auto-refreshes SoundCloud client_id once on HTTP 401 and persists fresh ID to cache file', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaijin-sc-test-'));
    const cacheFile = path.join(tmpDir, 'soundcloud-client.json');
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ clientId: 'staleClientId0123456789abcdef', expiresAt: Date.now() + 600_000 }),
      'utf8',
    );

    try {
      let apiAttempts = 0;
      const scProvider = new SoundCloudProvider({
        cacheFilePath: cacheFile,
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === 'https://soundcloud.com') {
            return new Response(
              '<script src="https://a-v2.sndcdn.com/assets/app-999.js"></script>',
              { status: 200 },
            );
          }
          if (url === 'https://a-v2.sndcdn.com/assets/app-999.js') {
            return new Response('const cfg={client_id:"freshClientId9876543210fedcba"};', {
              status: 200,
            });
          }
          if (url.startsWith('https://api-v2.soundcloud.com/search/tracks')) {
            apiAttempts += 1;
            if (url.includes('staleClientId0123456789abcdef')) {
              return new Response('Unauthorized', { status: 401 });
            }
            if (url.includes('freshClientId9876543210fedcba')) {
              return new Response(
                JSON.stringify({
                  collection: [
                    {
                      id: 424242,
                      title: 'Fresh Beat',
                      duration: 185000,
                      permalink_url: 'https://soundcloud.com/dj/fresh-beat',
                      artwork_url: 'https://i1.sndcdn.com/artworks-1-large.jpg',
                      user: { username: 'DJ Test' },
                    },
                  ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              );
            }
          }
          return new Response('Not found', { status: 404 });
        },
      });

      const tracks = await scProvider.search('fresh beat', 5);
      assert.equal(apiAttempts, 2, 'Expected 401 retry after client_id refresh');
      assert.equal(tracks.length, 1);
      assert.equal(tracks[0]?.identifier, 'sc:424242');
      assert.equal(tracks[0]?.artworkUrl, 'https://i1.sndcdn.com/artworks-1-t500x500.jpg');

      const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { clientId: string };
      assert.equal(persisted.clientId, 'freshClientId9876543210fedcba');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifies YtDlpManager binary priority, SHA-256 selfUpdate validation, and bundled yt-dlp.exe', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaijin-ytdlp-test-'));
    const userDir = path.join(tmpDir, 'user');
    const resourcesDir = path.join(tmpDir, 'resources');
    const exeName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    fs.mkdirSync(path.join(resourcesDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(resourcesDir, 'bin', exeName), 'bundled-bin');

    try {
      const fakePayload = Buffer.from('updated-yt-dlp-binary-payload');
      const validSha = crypto.createHash('sha256').update(fakePayload).digest('hex');

      const manager = new YtDlpManager({
        userDataDir: userDir,
        resourcesDir,
        customExecutor: async (_bin, args) => {
          if (args.includes('--version')) return { stdout: '2026.12.12\n', stderr: '' };
          return { stdout: '', stderr: '' };
        },
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('/releases/latest')) {
            return new Response(
              JSON.stringify({
                tag_name: '2026.12.20',
                html_url: 'https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.20',
                assets: [
                  {
                    name: exeName,
                    browser_download_url: 'https://downloads.example.com/yt-dlp.exe',
                    digest: `sha256:${validSha}`,
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url === 'https://downloads.example.com/yt-dlp.exe') {
            return new Response(fakePayload, { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      });

      // Initially resolves bundled binary
      assert.equal(manager.resolveBinary().source, 'bundled');

      // Check for update detects 2026.12.20 > 2026.12.12
      const check = await manager.checkForUpdate();
      assert.equal(check.updateAvailable, true);
      assert.equal(check.latestVersion, '2026.12.20');

      // Self-update downloads, verifies SHA-256, swaps atomically into userData/bin, and flips priority to 'user'
      const updateRes = await manager.selfUpdate();
      assert.equal(updateRes.updated, true);
      assert.equal(updateRes.source, 'user');
      assert.equal(manager.resolveBinary().source, 'user');
      assert.equal(
        fs.readFileSync(path.join(userDir, 'bin', exeName)).toString('utf8'),
        'updated-yt-dlp-binary-payload',
      );

      // SHA-256 mismatch must reject and NEVER overwrite existing binary
      const badManager = new YtDlpManager({
        userDataDir: userDir,
        resourcesDir,
        customExecutor: async () => ({ stdout: '2026.12.12\n', stderr: '' }),
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('/releases/latest')) {
            return new Response(
              JSON.stringify({
                tag_name: '2026.12.25',
                assets: [
                  {
                    name: exeName,
                    browser_download_url: 'https://downloads.example.com/corrupt.exe',
                    digest: 'sha256:' + '0'.repeat(64),
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(Buffer.from('corrupt-bytes'), { status: 200 });
        },
      });
      await assert.rejects(badManager.selfUpdate(), /SHA-256 mismatch/);

      // Also verify real bundled infra/bin/yt-dlp.exe if present in repo
      const repoYtDlp = path.resolve(process.cwd(), 'infra', 'bin', exeName);
      if (fs.existsSync(repoYtDlp)) {
        const realManager = new YtDlpManager({ repoRoot: process.cwd() });
        assert.equal(realManager.resolveBinary().source, 'bundled');
        const ver = await realManager.getVersion();
        assert.ok(ver && ver.length >= 6, `Expected valid yt-dlp version, got ${ver}`);
        const jsSupported = await realManager.supportsJsRuntimes();
        assert.equal(jsSupported, true);
        assert.equal(realManager.getActiveProcessCount(), 0);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
