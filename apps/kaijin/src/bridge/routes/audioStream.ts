import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { SearchSource } from '@kaijin-re-zero/shared';
import type { CacheRepository } from '../../db/repositories/cacheRepo.js';
import {
  extractYoutubeVideoId,
  resolveYoutubeAudioStreamFast,
  type ResolvedDirectStream,
} from '../../services/fastYoutubeService.js';
import type { LocalMusicService } from '../../services/localMusicService.js';
import type { MediaCacheService } from '../../services/mediaCacheService.js';
import { badRequest, notFound, serviceUnavailable } from '../../utils/errors.js';
import { createLogger } from '../../utils/logger.js';

const execFileAsync = promisify(execFile);
const log = createLogger('bridge:audio-stream');

const STREAM_URL_CACHE_TTL_MS = 25 * 60 * 1000;
const STREAM_KEY_PREFIX = 'stream_v5::';
const MAX_MEM_STREAMS = 200;
const UPSTREAM_CHUNK_BYTES = 512 * 1024;
const PER_CHUNK_TIMEOUT_MS = 12_000;
const RETRY_BACKOFF_MS = [200, 500] as const;
const RETRYABLE_HTTP_STATUSES = new Set([403, 410, 416, 500, 502, 503]);
const RETRYABLE_NET_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'EPIPE',
  'ECONNREFUSED',
]);
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

export type PreferAudioFormat = 'opus' | 'aac';

export interface AudioStreamMeta {
  codec: string | null;
  bitrateKbps: number | null;
  sampleRate: number | null;
  itag: number | null;
  loudnessDb: number | null;
  contentLength: number | null;
}

interface CachedStreamEntry extends ResolvedDirectStream {
  expiresAt: number;
}

const memStreamCache = new Map<string, CachedStreamEntry>();
const inFlightResolves = new Map<string, Promise<ResolvedDirectStream>>();

function makeStreamCacheKey(targetUri: string, prefer: PreferAudioFormat): string {
  return `${targetUri}::${prefer}`;
}

function normalizePrefer(raw?: string): PreferAudioFormat {
  return raw === 'aac' ? 'aac' : 'opus';
}

function isRefreshRequested(raw?: string): boolean {
  return raw === '1' || raw === 'true';
}

function getMemCachedStream(cacheKey: string): ResolvedDirectStream | null {
  const entry = memStreamCache.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    memStreamCache.delete(cacheKey);
    return null;
  }
  // Refresh LRU order
  memStreamCache.delete(cacheKey);
  memStreamCache.set(cacheKey, entry);
  const { expiresAt: _expiresAt, ...rest } = entry;
  return { ...rest };
}

function setMemCachedStream(cacheKey: string, value: ResolvedDirectStream): void {
  if (memStreamCache.has(cacheKey)) {
    memStreamCache.delete(cacheKey);
  } else if (memStreamCache.size >= MAX_MEM_STREAMS) {
    const oldest = memStreamCache.keys().next().value;
    if (oldest !== undefined) memStreamCache.delete(oldest);
  }
  memStreamCache.set(cacheKey, {
    ...value,
    expiresAt: Date.now() + STREAM_URL_CACHE_TTL_MS,
  });
}

function evictStreamCache(cacheKey: string, cacheRepo?: CacheRepository): void {
  memStreamCache.delete(cacheKey);
  if (cacheRepo) {
    cacheRepo.delete('stream', `${STREAM_KEY_PREFIX}${cacheKey}`);
  }
}

function buildBoundedRange(reqStart: number, reqEnd?: number, totalLength?: number): string {
  let end =
    reqEnd !== undefined
      ? Math.min(reqEnd, reqStart + UPSTREAM_CHUNK_BYTES - 1)
      : reqStart + UPSTREAM_CHUNK_BYTES - 1;
  if (totalLength && totalLength > 0 && reqStart < totalLength) {
    end = Math.min(end, totalLength - 1);
  }
  return `bytes=${reqStart}-${end}`;
}

function parseTotalFromContentRange(header: string | null): number | undefined {
  if (!header) return undefined;
  const match = /\/(\d+)$/.exec(header.trim());
  if (!match?.[1]) return undefined;
  const total = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(total) && total > 0 ? total : undefined;
}

const MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function inferLocalAudioMeta(
  filePath: string,
  sizeBytes: number,
  loudnessDb?: number | null,
): AudioStreamMeta {
  const ext = path.extname(filePath).toLowerCase();
  let codec: string;
  let bitrateKbps: number | null;
  let sampleRate: number | null;

  switch (ext) {
    case '.flac':
      codec = 'FLAC Lossless';
      bitrateKbps = 1000;
      sampleRate = 44100;
      break;
    case '.wav':
      codec = 'PCM WAV';
      bitrateKbps = 1411;
      sampleRate = 44100;
      break;
    case '.mp3':
      codec = 'MP3';
      bitrateKbps = 320;
      sampleRate = 44100;
      break;
    case '.m4a':
    case '.aac':
      codec = 'AAC';
      bitrateKbps = 256;
      sampleRate = 44100;
      break;
    case '.ogg':
    case '.opus':
      codec = 'Opus 48kHz';
      bitrateKbps = 160;
      sampleRate = 48000;
      break;
    case '.webm':
      codec = 'Opus 48kHz';
      bitrateKbps = 160;
      sampleRate = 48000;
      break;
    default:
      codec = 'Local Audio';
      bitrateKbps = null;
      sampleRate = null;
      break;
  }

  return {
    codec,
    bitrateKbps,
    sampleRate,
    itag: null,
    loudnessDb: loudnessDb ?? null,
    contentLength: sizeBytes,
  };
}

function inferContentTypeFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const mime = parsed.searchParams.get('mime');
    if (mime && mime.startsWith('audio/')) {
      return mime;
    }
    const ext = path.extname(parsed.pathname).toLowerCase();
    if (ext && MIME_BY_EXT[ext]) {
      return MIME_BY_EXT[ext];
    }
  } catch {
    // Ignore malformed URL
  }
  return 'audio/webm';
}

function inferMetaFromResolvedStream(stream: ResolvedDirectStream): AudioStreamMeta {
  const ct = (stream.contentType || 'audio/webm').toLowerCase();
  const isOpus = ct.includes('webm') || ct.includes('opus') || ct.includes('ogg');
  const isAac = ct.includes('mp4') || ct.includes('aac');
  return {
    codec: stream.codec ?? (isOpus ? 'Opus 48kHz' : isAac ? 'AAC' : stream.contentType),
    bitrateKbps: stream.bitrateKbps ?? (isOpus ? 160 : isAac ? 128 : null),
    sampleRate: stream.sampleRate ?? (isOpus ? 48000 : 44100),
    itag: stream.itag ?? null,
    loudnessDb: stream.loudnessDb ?? null,
    contentLength: stream.contentLength ?? null,
  };
}

function setAudioMetaHeaders(reply: FastifyReply, meta: AudioStreamMeta): void {
  reply.header('Accept-Ranges', 'bytes');
  if (meta.codec) {
    reply.header('X-Audio-Codec', meta.codec);
  }
  if (meta.bitrateKbps !== null && Number.isFinite(meta.bitrateKbps)) {
    reply.header('X-Audio-Bitrate', String(meta.bitrateKbps));
  }
  if (meta.sampleRate !== null && Number.isFinite(meta.sampleRate)) {
    reply.header('X-Audio-Sample-Rate', String(meta.sampleRate));
  }
  if (meta.itag !== null && Number.isFinite(meta.itag)) {
    reply.header('X-Audio-Itag', String(meta.itag));
  }
  if (meta.loudnessDb !== null && Number.isFinite(meta.loudnessDb)) {
    reply.header('X-Audio-Loudness-Db', String(meta.loudnessDb));
  }
}

function isSafeChildPath(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveTargetUri(identifier?: string, uri?: string): string {
  const trimmedUri = uri?.trim() || '';
  if (trimmedUri && /^https?:\/\//i.test(trimmedUri)) {
    return trimmedUri;
  }
  const trimmedId = identifier?.trim() || '';
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmedId)) {
    return `https://www.youtube.com/watch?v=${trimmedId}`;
  }
  if (/^https?:\/\//i.test(trimmedId)) {
    return trimmedId;
  }
  return '';
}

function isDirectAudioUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
      return true;
    }
    const ext = path.extname(parsed.pathname).toLowerCase();
    return Boolean(ext && MIME_BY_EXT[ext]);
  } catch {
    return false;
  }
}

function isRetryableNetworkError(err: unknown, clientAborted: boolean): boolean {
  if (clientAborted) return false;
  if (!err || typeof err !== 'object') return false;

  const e = err as { name?: string; code?: string; message?: string; cause?: unknown };
  if (e.name === 'TimeoutError' || e.name === 'AbortError') {
    return true;
  }
  if (typeof e.code === 'string' && RETRYABLE_NET_CODES.has(e.code)) {
    return true;
  }
  if (e.cause && typeof e.cause === 'object') {
    const c = e.cause as { code?: string; name?: string; message?: string };
    if (typeof c.code === 'string' && RETRYABLE_NET_CODES.has(c.code)) {
      return true;
    }
    if (c.name === 'TimeoutError' || c.name === 'AbortError') {
      return true;
    }
  }
  const msg = `${e.message ?? ''}`.toLowerCase();
  return (
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('und_err_socket') ||
    msg.includes('terminated') ||
    msg.includes('other side closed') ||
    msg.includes('fetch failed')
  );
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function resolveRemoteAudioUrl(
  targetUri: string,
  opts: {
    cacheRepo?: CacheRepository;
    prefer?: PreferAudioFormat;
    bypassCache?: boolean;
    forceRefreshVisitorData?: boolean;
    forceYtDlp?: boolean;
  } = {},
): Promise<ResolvedDirectStream> {
  const prefer = opts.prefer ?? 'opus';
  const cacheKey = makeStreamCacheKey(targetUri, prefer);

  if (!opts.bypassCache) {
    const memHit = getMemCachedStream(cacheKey);
    if (memHit) return memHit;

    const dbCached = opts.cacheRepo?.get<ResolvedDirectStream>(
      'stream',
      `${STREAM_KEY_PREFIX}${cacheKey}`,
    );
    if (dbCached?.url) {
      const normalized: ResolvedDirectStream = {
        ...dbCached,
        userAgent: dbCached.userAgent || DEFAULT_UA,
        contentType: dbCached.contentType || 'audio/webm',
        ...(typeof dbCached.contentLength === 'number' && dbCached.contentLength > 0
          ? { contentLength: dbCached.contentLength }
          : {}),
      };
      setMemCachedStream(cacheKey, normalized);
      return normalized;
    }
  }

  const existingFlight = !opts.bypassCache ? inFlightResolves.get(cacheKey) : undefined;
  if (existingFlight) {
    return existingFlight;
  }

  const work = (async (): Promise<ResolvedDirectStream> => {
    // 0. Direct audio URLs (including local test servers & direct CDN audio files)
    const videoId = extractYoutubeVideoId(targetUri);
    if (!videoId && isDirectAudioUrl(targetUri)) {
      const contentType = inferContentTypeFromUrl(targetUri);
      const isOpus = contentType.includes('webm') || contentType.includes('opus');
      const isAac = contentType.includes('mp4') || contentType.includes('aac');
      const direct: ResolvedDirectStream = {
        url: targetUri,
        userAgent: DEFAULT_UA,
        contentType,
        codec: isOpus ? 'Opus 48kHz' : isAac ? 'AAC' : contentType,
        bitrateKbps: isOpus ? 160 : isAac ? 128 : undefined,
        sampleRate: isOpus ? 48000 : 44100,
        loudnessDb: null,
        clientName: 'DIRECT',
      };
      setMemCachedStream(cacheKey, direct);
      return direct;
    }

    // 1. Fast pure-Node InnerTube resolver (VISIONOS -> ANDROID_VR -> ANDROID_SDKLESS)
    if (videoId && !opts.forceYtDlp) {
      const fast = await resolveYoutubeAudioStreamFast(videoId, {
        preferFormat: prefer,
        forceRefreshVisitorData: opts.forceRefreshVisitorData,
      });
      if (fast) {
        setMemCachedStream(cacheKey, fast);
        opts.cacheRepo?.set(
          'stream',
          `${STREAM_KEY_PREFIX}${cacheKey}`,
          fast,
          STREAM_URL_CACHE_TTL_MS,
        );
        return fast;
      }
    }

    // 2. Fallback to yt-dlp (supports both Opus/WebM and AAC/M4A)
    const ytdlpFormat =
      prefer === 'aac'
        ? 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=webm]/bestaudio'
        : 'bestaudio[acodec=opus][ext=webm]/bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio';
    try {
      const { stdout } = await execFileAsync(
        'yt-dlp',
        [
          '--no-playlist',
          '--no-warnings',
          '--no-check-certificates',
          '--extractor-args',
          'youtube:player_client=visionos,android_vr,android_sdkless',
          '--force-ipv4',
          '-f',
          ytdlpFormat,
          '-g',
          targetUri,
        ],
        { timeout: 18_000, maxBuffer: 1024 * 1024, windowsHide: true },
      );
      const directUrl = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => /^https?:\/\//i.test(l));

      if (!directUrl) {
        throw new Error('yt-dlp returned no playable audio stream URL');
      }

      const contentType = inferContentTypeFromUrl(directUrl);
      const isOpus = contentType.includes('webm') || contentType.includes('opus');
      const isAac = contentType.includes('mp4') || contentType.includes('aac');
      const resolved: ResolvedDirectStream = {
        url: directUrl,
        userAgent: DEFAULT_UA,
        contentType,
        codec: isOpus ? 'Opus 48kHz' : isAac ? 'AAC' : contentType,
        sampleRate: isOpus ? 48000 : 44100,
        bitrateKbps: isOpus ? 160 : isAac ? 128 : undefined,
        loudnessDb: null,
        clientName: 'YT_DLP',
      };
      setMemCachedStream(cacheKey, resolved);
      opts.cacheRepo?.set(
        'stream',
        `${STREAM_KEY_PREFIX}${cacheKey}`,
        resolved,
        STREAM_URL_CACHE_TTL_MS,
      );
      return resolved;
    } catch (err) {
      log.warn(`Failed to resolve audio stream for ${targetUri}:`, err);
      throw serviceUnavailable(
        'Could not resolve direct audio stream. Ensure yt-dlp is installed on PATH.',
        'AUDIO_STREAM_RESOLVE_FAILED',
      );
    }
  })();

  if (!opts.bypassCache) {
    inFlightResolves.set(cacheKey, work);
  }
  try {
    return await work;
  } finally {
    if (inFlightResolves.get(cacheKey) === work) {
      inFlightResolves.delete(cacheKey);
    }
  }
}

function findLocalAudioFile(
  localMusicService: LocalMusicService,
  identifier?: string,
  localPath?: string,
): { fullPath: string; loudnessDb: number | null } | null {
  const localCandidate = localPath || identifier || '';
  if (!localCandidate) return null;

  const scanned = localMusicService.findByLavalinkIdentifier(localCandidate);
  if (scanned) {
    const full = path.resolve(localMusicService.getMusicDir(), scanned.relativePath);
    if (fs.existsSync(full)) {
      return { fullPath: full, loudnessDb: scanned.loudnessDb ?? null };
    }
  } else if (localPath) {
    const directFull = path.isAbsolute(localPath)
      ? localPath
      : path.resolve(localMusicService.getMusicDir(), localPath);
    if (isSafeChildPath(localMusicService.getMusicDir(), directFull) && fs.existsSync(directFull)) {
      return { fullPath: directFull, loudnessDb: null };
    }
  }

  return null;
}

export function registerAudioStreamRoutes(
  app: FastifyInstance,
  deps: {
    localMusicService: LocalMusicService;
    cacheRepo?: CacheRepository;
    mediaCacheService?: MediaCacheService;
  },
): void {
  // Background pre-resolution endpoint for instant Next/Skip & hover pre-warming
  app.post<{
    Body: {
      tracks?: Array<{ identifier?: string; uri?: string; localPath?: string; prefer?: string }>;
    };
  }>('/api/audio/prefetch', async (req) => {
    const items = Array.isArray(req.body?.tracks) ? req.body.tracks.slice(0, 4) : [];
    let queued = 0;

    for (const item of items) {
      if (item.localPath) continue;
      const targetUri = resolveTargetUri(item.identifier, item.uri);
      if (!targetUri) continue;
      const prefer = normalizePrefer(item.prefer);
      const cacheKey = makeStreamCacheKey(targetUri, prefer);
      if (getMemCachedStream(cacheKey) || inFlightResolves.has(cacheKey)) continue;
      queued++;
      void resolveRemoteAudioUrl(targetUri, {
        cacheRepo: deps.cacheRepo,
        prefer,
      }).catch(() => undefined);
    }

    return { queued };
  });

  // Audio metadata endpoint for codec/bitrate/sampleRate/loudness inspection
  app.get<{
    Querystring: {
      identifier?: string;
      uri?: string;
      localPath?: string;
      prefer?: string;
      refresh?: string;
      token?: string;
    };
  }>('/api/audio/meta', async (req): Promise<AudioStreamMeta> => {
    const { identifier, uri, localPath, prefer: rawPrefer, refresh: rawRefresh } = req.query ?? {};

    const localHit = findLocalAudioFile(deps.localMusicService, identifier, localPath);
    if (localHit) {
      const stat = fs.statSync(localHit.fullPath);
      return inferLocalAudioMeta(localHit.fullPath, stat.size, localHit.loudnessDb);
    }

    const targetUri = resolveTargetUri(identifier, uri);
    if (!targetUri) {
      throw badRequest(
        'Provide a valid localPath, uri, or track identifier.',
        'INVALID_STREAM_TARGET',
      );
    }

    const prefer = normalizePrefer(rawPrefer);
    const forceRefresh = isRefreshRequested(rawRefresh);
    const cacheKey = makeStreamCacheKey(targetUri, prefer);
    if (forceRefresh) {
      evictStreamCache(cacheKey, deps.cacheRepo);
    } else if (deps.mediaCacheService) {
      const diskHit = deps.mediaCacheService.getAudioEntry(cacheKey);
      if (diskHit) {
        return {
          codec: diskHit.meta.codec,
          bitrateKbps: diskHit.meta.bitrateKbps,
          sampleRate: diskHit.meta.sampleRate,
          itag: diskHit.meta.itag,
          loudnessDb: diskHit.meta.loudnessDb,
          contentLength: diskHit.meta.sizeBytes,
        };
      }
    }

    const resolved = await resolveRemoteAudioUrl(targetUri, {
      cacheRepo: deps.cacheRepo,
      prefer,
      bypassCache: forceRefresh,
      forceRefreshVisitorData: forceRefresh,
    });

    return inferMetaFromResolvedStream(resolved);
  });

  app.get<{
    Querystring: {
      identifier?: string;
      uri?: string;
      localPath?: string;
      token?: string;
      refresh?: string;
      prefer?: string;
      attempt?: string;
      title?: string;
      author?: string;
      artworkUrl?: string;
      durationMs?: string;
      source?: string;
    };
  }>('/api/audio/stream', async (req, reply) => {
    const {
      identifier,
      uri,
      localPath,
      refresh: rawRefresh,
      prefer: rawPrefer,
      attempt: rawAttempt,
      title: hintTitle,
      author: hintAuthor,
      artworkUrl: hintArtworkUrl,
      durationMs: hintDurationMs,
      source: hintSource,
    } = req.query ?? {};

    // 1. Direct local audio file streaming with HTTP 206 Range support (< 5ms, zero transcoding)
    const localHit = findLocalAudioFile(deps.localMusicService, identifier, localPath);
    if (localHit) {
      const stat = fs.statSync(localHit.fullPath);
      const total = stat.size;
      const contentType = getMimeType(localHit.fullPath);
      const localMeta = inferLocalAudioMeta(localHit.fullPath, total, localHit.loudnessDb);
      const rangeHeader = req.headers.range;

      setAudioMetaHeaders(reply, localMeta);
      reply.header('Content-Type', contentType);
      reply.header('Cache-Control', 'private, max-age=3600');

      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (!match) {
          reply.code(416).header('Content-Range', `bytes */${total}`).send();
          return reply;
        }
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
        if (start >= total || start > end || start < 0) {
          reply.code(416).header('Content-Range', `bytes */${total}`).send();
          return reply;
        }
        const chunkSize = end - start + 1;
        reply
          .code(206)
          .header('Content-Range', `bytes ${start}-${end}/${total}`)
          .header('Content-Length', String(chunkSize));
        return reply.send(fs.createReadStream(localHit.fullPath, { start, end }));
      }

      reply.code(200).header('Content-Length', String(total));
      return reply.send(fs.createReadStream(localHit.fullPath));
    }

    // 2. Remote URL fast resolution + bounded-range chunk proxy
    // Never send open-ended Range (bytes=0-) or missing Range to googlevideo,
    // which returns HTTP 403; bounded 512KB byte ranges return 206 reliably.
    const targetUri = resolveTargetUri(identifier, uri);
    if (!targetUri) {
      throw badRequest(
        'Provide a valid localPath, uri, or track identifier to stream.',
        'INVALID_STREAM_TARGET',
      );
    }

    const prefer = normalizePrefer(rawPrefer);
    const forceRefresh = isRefreshRequested(rawRefresh);
    const clientAttempt = rawAttempt ? Number.parseInt(rawAttempt, 10) : 0;
    const cacheKey = makeStreamCacheKey(targetUri, prefer);

    if (forceRefresh) {
      evictStreamCache(cacheKey, deps.cacheRepo);
    } else if (deps.mediaCacheService) {
      const diskHit = deps.mediaCacheService.getAudioEntry(cacheKey);
      if (diskHit) {
        try {
          const stat = fs.statSync(diskHit.filePath);
          const total = stat.size;
          const rangeHeader = req.headers.range;
          const diskMeta: AudioStreamMeta = {
            codec: diskHit.meta.codec,
            bitrateKbps: diskHit.meta.bitrateKbps,
            sampleRate: diskHit.meta.sampleRate,
            itag: diskHit.meta.itag,
            loudnessDb: diskHit.meta.loudnessDb,
            contentLength: total,
          };

          setAudioMetaHeaders(reply, diskMeta);
          reply.header('Content-Type', diskHit.meta.contentType || 'audio/webm');
          reply.header('Cache-Control', 'private, max-age=3600');
          reply.header('X-Cache', 'HIT');

          if (rangeHeader) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
            if (!match) {
              reply.code(416).header('Content-Range', `bytes */${total}`).send();
              return reply;
            }
            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
            if (start >= total || start > end || start < 0) {
              reply.code(416).header('Content-Range', `bytes */${total}`).send();
              return reply;
            }
            const chunkSize = end - start + 1;
            reply
              .code(206)
              .header('Content-Range', `bytes ${start}-${end}/${total}`)
              .header('Content-Length', String(chunkSize));
            return reply.send(fs.createReadStream(diskHit.filePath, { start, end }));
          }

          reply.code(200).header('Content-Length', String(total));
          return reply.send(fs.createReadStream(diskHit.filePath));
        } catch (err) {
          log.warn('Failed serving disk cache hit, falling back to remote stream:', err);
        }
      }
    }

    // Per-request AbortController linked to client disconnect
    const requestAbort = new AbortController();
    const abortOnDisconnect = () => {
      if (!requestAbort.signal.aborted) {
        requestAbort.abort(new Error('Client disconnected'));
      }
    };
    req.raw.on('aborted', abortOnDisconnect);
    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded) {
        abortOnDisconnect();
      }
    });

    let resolved = await resolveRemoteAudioUrl(targetUri, {
      cacheRepo: deps.cacheRepo,
      prefer,
      bypassCache: forceRefresh,
      forceRefreshVisitorData: forceRefresh,
    });

    if (deps.mediaCacheService && !forceRefresh) {
      const parsedDuration = hintDurationMs ? Number.parseInt(hintDurationMs, 10) : NaN;
      const validSources = new Set<SearchSource>([
        'ytmusic',
        'youtube',
        'soundcloud',
        'spotify',
        'bandcamp',
        'local',
        'url',
      ]);
      const normalizedSource =
        hintSource && validSources.has(hintSource as SearchSource)
          ? (hintSource as SearchSource)
          : undefined;
      deps.mediaCacheService.cacheAudioInBackground(cacheKey, resolved, {
        identifier: identifier || targetUri,
        title: hintTitle,
        author: hintAuthor,
        artworkUrl: hintArtworkUrl,
        durationMs: Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : undefined,
        uri: targetUri,
        source: normalizedSource,
      });
    }

    const fetchBoundedChunk = async (reqStart: number, reqEnd?: number): Promise<Response> => {
      const rangeValue = buildBoundedRange(reqStart, reqEnd, resolved.contentLength);
      let lastRes: Response | null = null;
      let lastErr: unknown = null;

      for (let retry = 0; retry <= RETRY_BACKOFF_MS.length; retry += 1) {
        if (requestAbort.signal.aborted) {
          throw requestAbort.signal.reason ?? new Error('Client disconnected');
        }

        const currentRange = buildBoundedRange(reqStart, reqEnd, resolved.contentLength);
        const chunkSignal = AbortSignal.any([
          requestAbort.signal,
          AbortSignal.timeout(PER_CHUNK_TIMEOUT_MS),
        ]);

        try {
          const res = await fetch(resolved.url, {
            headers: {
              'User-Agent': resolved.userAgent || DEFAULT_UA,
              Range: currentRange,
            },
            signal: chunkSignal,
          });

          if (!RETRYABLE_HTTP_STATUSES.has(res.status)) {
            const discoveredTotal = parseTotalFromContentRange(res.headers.get('content-range'));
            if (discoveredTotal && !resolved.contentLength) {
              resolved = { ...resolved, contentLength: discoveredTotal };
              setMemCachedStream(cacheKey, resolved);
            }
            return res;
          }

          lastRes = res;
          if (retry >= RETRY_BACKOFF_MS.length) {
            return res;
          }

          await res.body?.cancel().catch(() => undefined);
          log.warn('Upstream chunk returned retryable HTTP status, re-resolving', {
            stage: 'bridge',
            httpStatus: res.status,
            range: currentRange,
            targetUri,
            attempt: retry + 1,
            clientAttempt,
          });
        } catch (err) {
          if (requestAbort.signal.aborted) {
            throw err;
          }
          lastErr = err;
          if (!isRetryableNetworkError(err, requestAbort.signal.aborted) || retry >= RETRY_BACKOFF_MS.length) {
            log.warn('Upstream chunk fetch failed', {
              stage: 'bridge',
              httpStatus: null,
              range: currentRange,
              targetUri,
              attempt: retry + 1,
              clientAttempt,
              error: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
          log.warn('Upstream chunk network error, retrying', {
            stage: 'bridge',
            httpStatus: null,
            range: currentRange,
            targetUri,
            attempt: retry + 1,
            clientAttempt,
            error: err instanceof Error ? err.message : String(err),
          });
        }

        const backoffMs = RETRY_BACKOFF_MS[retry];
        await delay(backoffMs, requestAbort.signal);

        evictStreamCache(cacheKey, deps.cacheRepo);
        const isFinalAttempt = retry === RETRY_BACKOFF_MS.length - 1;
        resolved = await resolveRemoteAudioUrl(targetUri, {
          cacheRepo: deps.cacheRepo,
          prefer,
          bypassCache: true,
          forceRefreshVisitorData: true,
          forceYtDlp: isFinalAttempt,
        });
      }

      if (lastRes) return lastRes;
      throw lastErr ?? new Error(`Failed to fetch bounded chunk ${rangeValue}`);
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        if (resolved.contentLength) {
          reply.code(416).header('Content-Range', `bytes */${resolved.contentLength}`);
        } else {
          reply.code(416);
        }
        return reply.send();
      }

      const reqStart = Number(match[1]);
      const reqEnd = match[2] ? Number(match[2]) : undefined;
      if (
        !Number.isSafeInteger(reqStart) ||
        reqStart < 0 ||
        (reqEnd !== undefined && (!Number.isSafeInteger(reqEnd) || reqEnd < reqStart)) ||
        (resolved.contentLength !== undefined && reqStart >= resolved.contentLength)
      ) {
        if (resolved.contentLength) {
          reply.code(416).header('Content-Range', `bytes */${resolved.contentLength}`);
        } else {
          reply.code(416);
        }
        return reply.send();
      }

      const upstream = await fetchBoundedChunk(reqStart, reqEnd);
      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => undefined);
        log.warn('Unrecoverable ranged upstream audio stream failure', {
          stage: 'bridge',
          httpStatus: upstream.status,
          range: rangeHeader,
          targetUri,
          attempt: clientAttempt,
        });
        throw notFound(
          `Upstream audio stream returned HTTP ${upstream.status}`,
          'UPSTREAM_STREAM_ERROR',
        );
      }

      const contentType =
        upstream.headers.get('content-type') || resolved.contentType || 'audio/webm';
      const contentLength = upstream.headers.get('content-length');
      const contentRange = upstream.headers.get('content-range');
      const meta = inferMetaFromResolvedStream(resolved);

      reply.code(upstream.status);
      reply.header('Content-Type', contentType);
      setAudioMetaHeaders(reply, meta);
      if (contentLength) reply.header('Content-Length', contentLength);
      if (contentRange) reply.header('Content-Range', contentRange);

      if (!upstream.body) {
        return reply.send();
      }

      const nodeStream = Readable.fromWeb(upstream.body as unknown as WebReadableStream);
      return reply.send(nodeStream);
    }

    // No Range header from client: fetch bounded 512KB chunks sequentially and return 200 OK
    const firstChunk = await fetchBoundedChunk(0);
    if (!firstChunk.ok && firstChunk.status !== 206) {
      await firstChunk.body?.cancel().catch(() => undefined);
      log.warn('Unrecoverable initial chunk upstream failure', {
        stage: 'bridge',
        httpStatus: firstChunk.status,
        range: buildBoundedRange(0, undefined, resolved.contentLength),
        targetUri,
        attempt: clientAttempt,
      });
      throw notFound(
        `Upstream audio stream returned HTTP ${firstChunk.status}`,
        'UPSTREAM_STREAM_ERROR',
      );
    }

    const contentType =
      firstChunk.headers.get('content-type') || resolved.contentType || 'audio/webm';
    const total =
      parseTotalFromContentRange(firstChunk.headers.get('content-range')) ??
      resolved.contentLength ??
      (() => {
        const cl = firstChunk.headers.get('content-length');
        const parsed = cl ? Number.parseInt(cl, 10) : NaN;
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
      })();

    const meta = inferMetaFromResolvedStream({
      ...resolved,
      ...(total !== undefined ? { contentLength: total } : {}),
    });

    reply.code(200);
    reply.header('Content-Type', contentType);
    setAudioMetaHeaders(reply, meta);
    if (total !== undefined) {
      reply.header('Content-Length', String(total));
    }

    if (!firstChunk.body) {
      return reply.send();
    }

    async function* streamBoundedChunks(): AsyncGenerator<Buffer, void, unknown> {
      let offset = 0;

      const drainResponse = async function* (
        res: Response,
      ): AsyncGenerator<Buffer, number, unknown> {
        let bytesRead = 0;
        if (!res.body) return bytesRead;
        const reader = (res.body as unknown as WebReadableStream<Uint8Array>).getReader();
        try {
          while (true) {
            if (requestAbort.signal.aborted) break;
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              bytesRead += value.byteLength;
              offset += value.byteLength;
              yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            }
          }
        } finally {
          reader.releaseLock();
        }
        return bytesRead;
      };

      try {
        yield* drainResponse(firstChunk);
      } catch (err) {
        if (requestAbort.signal.aborted) return;
        log.warn('Mid-chunk read error on initial chunk, attempting recovery', {
          stage: 'bridge',
          httpStatus: firstChunk.status,
          range: `bytes=${offset}-`,
          targetUri,
          attempt: clientAttempt,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (total === undefined) return;

      while (offset < total && !requestAbort.signal.aborted) {
        let recovered = false;
        let lastHttpStatus: number | null = null;
        let lastRange = buildBoundedRange(offset, undefined, total);

        for (let chunkRetry = 0; chunkRetry <= RETRY_BACKOFF_MS.length; chunkRetry += 1) {
          if (requestAbort.signal.aborted) return;
          lastRange = buildBoundedRange(offset, undefined, total);

          try {
            const nextChunk = await fetchBoundedChunk(offset);
            lastHttpStatus = nextChunk.status;

            if ((!nextChunk.ok && nextChunk.status !== 206) || !nextChunk.body) {
              await nextChunk.body?.cancel().catch(() => undefined);
              if (chunkRetry < RETRY_BACKOFF_MS.length) {
                await delay(RETRY_BACKOFF_MS[chunkRetry], requestAbort.signal);
                continue;
              }
              break;
            }

            const startOffset = offset;
            yield* drainResponse(nextChunk);
            if (offset > startOffset) {
              recovered = true;
              break;
            }
            // Zero bytes returned
            break;
          } catch (err) {
            if (requestAbort.signal.aborted) return;
            if (chunkRetry < RETRY_BACKOFF_MS.length) {
              log.warn('Mid-stream chunk error, retrying from current offset', {
                stage: 'bridge',
                httpStatus: lastHttpStatus,
                range: lastRange,
                targetUri,
                attempt: chunkRetry + 1,
                error: err instanceof Error ? err.message : String(err),
              });
              await delay(RETRY_BACKOFF_MS[chunkRetry], requestAbort.signal).catch(() => undefined);
              continue;
            }
            log.warn('Unrecoverable mid-stream chunk failure', {
              stage: 'bridge',
              httpStatus: lastHttpStatus,
              range: lastRange,
              targetUri,
              attempt: chunkRetry + 1,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (!recovered) {
          log.warn('Stopping 200 OK bounded chunk stream after unrecoverable chunk failure', {
            stage: 'bridge',
            httpStatus: lastHttpStatus,
            range: lastRange,
            targetUri,
            attempt: RETRY_BACKOFF_MS.length + 1,
          });
          break;
        }
      }
    }

    return reply.send(Readable.from(streamBoundedChunks()));
  });
}
