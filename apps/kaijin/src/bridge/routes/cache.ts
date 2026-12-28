import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import {
  PatchCacheConfigRequestSchema,
  parseCanonicalTrackId,
  type CachedTrackEntry,
  type CachedTracksResponse,
  type DeleteResponse,
  type MediaCacheStats,
  type Track,
} from '@kaijin-re-zero/shared';
import type { AudioSourceService } from '../../audio/audioSourceService.js';
import { HlsAssembler } from '../../audio/hlsAssembler.js';
import type { CacheRepository } from '../../db/repositories/cacheRepo.js';
import type { LocalMusicService } from '../../services/localMusicService.js';
import type { MediaCacheService } from '../../services/mediaCacheService.js';
import { badRequest, serviceUnavailable } from '../../utils/errors.js';
import { parseOrThrow } from '../auth.js';

export function registerCacheRoutes(
  app: FastifyInstance,
  deps: {
    mediaCacheService: MediaCacheService;
    localMusicService: LocalMusicService;
    audioSourceService?: AudioSourceService;
    cacheRepo?: CacheRepository;
  },
): void {
  const hlsAssembler = new HlsAssembler();
  app.addHook('onClose', () => {
    hlsAssembler.dispose();
  });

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

  app.post<{ Body: { track?: Track } }>(
    '/api/offline/download',
    async (req): Promise<CachedTrackEntry> => {
      const track = req.body?.track;
      if (!track || (!track.identifier && !track.uri)) {
        throw badRequest('Provide a valid track to download.', 'INVALID_OFFLINE_TRACK');
      }
      if (track.source === 'local' || track.localPath) {
        throw badRequest('Local files are already stored on this PC.', 'OFFLINE_LOCAL_TRACK');
      }
      if (track.isStream) {
        throw badRequest(
          'Live streams cannot be downloaded for offline playback.',
          'OFFLINE_STREAM_UNSUPPORTED',
        );
      }

      // Idempotent: return immediately if already cached on disk
      const existing = deps.mediaCacheService.findAudioEntryByTrack(
        track.identifier,
        track.uri ?? undefined,
      );
      if (existing) {
        const meta = existing.meta;
        return {
          encoded: '',
          identifier: meta.track.identifier,
          title: meta.track.title,
          author: meta.track.author,
          durationMs: meta.track.durationMs,
          isStream: false,
          isSeekable: true,
          uri: meta.track.uri,
          artworkUrl: meta.track.artworkUrl,
          source: meta.track.source,
          isrc: null,
          localPath: null,
          requester: null,
          loudnessDb: meta.loudnessDb ?? null,
          cacheKey: meta.cacheKey,
          sizeBytes: meta.sizeBytes,
          cachedAt: meta.cachedAt,
          lastAccessedAt: new Date(meta.lastAccessedAt || Date.now()).toISOString(),
          codec: meta.codec,
        };
      }

      if (!deps.audioSourceService) {
        throw serviceUnavailable('Audio source service unavailable.', 'OFFLINE_DOWNLOAD_FAILED');
      }

      const parsed = track.identifier ? parseCanonicalTrackId(track.identifier) : null;
      const diskTarget =
        track.uri && /^https?:\/\//i.test(track.uri)
          ? track.uri
          : parsed?.canonicalId || track.identifier;
      const diskCacheKey = `${diskTarget}::opus`;

      const resolved = await deps.audioSourceService.resolveStream(
        {
          identifier: parsed?.canonicalId || track.identifier,
          uri: track.uri ?? null,
          source: track.source,
          title: track.title,
          author: track.author,
          durationMs: track.durationMs,
          isrc: track.isrc ?? null,
        },
        { preferFormat: 'opus' },
      );

      const trackHint = {
        identifier: track.identifier,
        title: track.title,
        author: track.author,
        durationMs: track.durationMs,
        uri: track.uri ?? null,
        artworkUrl: track.artworkUrl ?? null,
        source: track.source,
      };

      if (resolved.isHls || /\.m3u8(\?|$)/i.test(resolved.url)) {
        const asset = await hlsAssembler.getOrAssemble(diskCacheKey, resolved.url, {
          userAgent:
            resolved.userAgent ||
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          contentType: resolved.contentType || 'audio/mp4',
        });
        const hlsBuffer =
          asset.storage === 'memory' ? asset.buffer : await fs.promises.readFile(asset.filePath);
        const hit = await deps.mediaCacheService.putAudioBuffer(diskCacheKey, hlsBuffer, {
          contentType: asset.contentType || 'audio/mp4',
          codec: resolved.codec ?? 'AAC',
          bitrateKbps: resolved.bitrateKbps ?? null,
          sampleRate: resolved.sampleRate ?? null,
          itag: resolved.itag ?? null,
          loudnessDb: resolved.loudnessDb ?? null,
          track: trackHint,
        });
        const meta = hit.meta;
        return {
          encoded: '',
          identifier: meta.track.identifier,
          title: meta.track.title,
          author: meta.track.author,
          durationMs: meta.track.durationMs,
          isStream: false,
          isSeekable: true,
          uri: meta.track.uri,
          artworkUrl: meta.track.artworkUrl,
          source: meta.track.source,
          isrc: null,
          localPath: null,
          requester: null,
          loudnessDb: meta.loudnessDb ?? null,
          cacheKey: meta.cacheKey,
          sizeBytes: meta.sizeBytes,
          cachedAt: meta.cachedAt,
          lastAccessedAt: new Date(meta.lastAccessedAt || Date.now()).toISOString(),
          codec: meta.codec,
        };
      }

      return deps.mediaCacheService.downloadTrackNow(diskCacheKey, resolved, trackHint);
    },
  );

  app.delete<{ Params: { key: string } }>(
    '/api/offline/tracks/:key',
    async (req): Promise<DeleteResponse> => {
      const rawKey = req.params?.key ?? '';
      let key = rawKey;
      try {
        key = decodeURIComponent(rawKey);
      } catch {
        key = rawKey;
      }
      await deps.mediaCacheService.deleteAudioEntry(key);
      return { deleted: true };
    },
  );

  app.delete('/api/offline/tracks', async (): Promise<DeleteResponse> => {
    await deps.mediaCacheService.clearAudioEntries();
    return { deleted: true };
  });
}
