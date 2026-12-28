import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

/**
 * Dev-only middleware that emulates the Android native loopback audio proxy so the
 * mobile runtime can be exercised in a desktop browser (`?mobile=1`).
 *
 * Stream resolution is delegated to the page over SSE (`/__rezero_mobile/events` ->
 * page resolves with the in-WebView mobile engine -> POST `/__rezero_mobile/resolve-result`),
 * mirroring the native `evaluateJavascript` + Capacitor plugin callback protocol.
 */

interface ResolvedStream {
  url: string;
  userAgent?: string;
  headers?: Record<string, string> | null;
  contentType?: string;
  codec?: string | null;
  bitrateKbps?: number | null;
  sampleRate?: number | null;
  itag?: number | null;
  loudnessDb?: number | null;
  contentLength?: number | null;
  isHls?: boolean;
  sourceProvider?: string | null;
  expiresAt?: number | null;
}

interface PendingResolution {
  resolve: (stream: ResolvedStream) => void;
  reject: (error: Error) => void;
}

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const RESOLVE_TIMEOUT_MS = 30_000;
const STREAM_TTL_MS = 15 * 60 * 1000;

class ProxyHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function writeCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, X-Audio-Codec, X-Audio-Bitrate, X-Audio-Sample-Rate, X-Audio-Itag, X-Audio-Loudness-Db',
  );
}

const DEV_LIVE_BG_DIR = path.join(os.tmpdir(), 'spotibai-dev-live-bg');
const DEV_LIVE_BG_MANIFEST = path.join(DEV_LIVE_BG_DIR, 'active.json');
const MAX_DEV_LIVE_BG_BYTES = 100 * 1024 * 1024;
const DEV_OFFLINE_DIR = path.join(os.tmpdir(), 'spotibai-dev-offline');
const DEV_OFFLINE_INDEX = path.join(DEV_OFFLINE_DIR, 'index.json');

interface DevOfflineRecord {
  cacheKey: string;
  fileName: string;
  artworkFileName?: string | null;
  contentType: string;
  codec?: string | null;
  bitrateKbps?: number | null;
  sampleRate?: number | null;
  itag?: number | null;
  loudnessDb?: number | null;
  sizeBytes: number;
  cachedAtMs: number;
  lastAccessedAtMs: number;
  track: Record<string, unknown>;
}

function readDevOfflineIndex(): DevOfflineRecord[] {
  try {
    if (!fs.existsSync(DEV_OFFLINE_INDEX)) return [];
    const parsed = JSON.parse(fs.readFileSync(DEV_OFFLINE_INDEX, 'utf8'));
    return Array.isArray(parsed) ? (parsed as DevOfflineRecord[]) : [];
  } catch {
    return [];
  }
}

function writeDevOfflineIndex(records: DevOfflineRecord[]): void {
  fs.mkdirSync(DEV_OFFLINE_DIR, { recursive: true });
  fs.writeFileSync(DEV_OFFLINE_INDEX, JSON.stringify(records, null, 2));
}

function findDevOfflineTrack(identifier: string, uri: string): { rec: DevOfflineRecord; filePath: string } | null {
  const id = identifier.trim();
  const u = uri.trim();
  if (!id && !u) return null;
  for (const rec of readDevOfflineIndex()) {
    const recId = typeof rec.track.identifier === 'string' ? rec.track.identifier.trim() : '';
    const recUri = typeof rec.track.uri === 'string' ? rec.track.uri.trim() : '';
    if ((id && recId === id) || (u && recUri === u)) {
      const fp = path.join(DEV_OFFLINE_DIR, rec.fileName);
      if (fs.existsSync(fp)) return { rec, filePath: fp };
    }
  }
  return null;
}

function detectDevMediaMagic(buf: Buffer): { mime: string; ext: string; mediaType: 'image' | 'video'; animated: boolean } | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: 'png', mediaType: 'image', animated: false };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg', mediaType: 'image', animated: false };
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return { mime: 'image/gif', ext: 'gif', mediaType: 'image', animated: true };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp', mediaType: 'image', animated: buf.includes(Buffer.from('ANIM')) };
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { mime: 'video/mp4', ext: 'mp4', mediaType: 'video', animated: true };
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mime: 'video/webm', ext: 'webm', mediaType: 'video', animated: true };
  }
  return null;
}

function guessDevBgMime(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  writeCors(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// --- HLS assembly (mirrors kaijin's HlsAssembler / the native Kotlin assembler) ---

type ParsedPlaylist =
  | { kind: 'master'; variantUrls: string[] }
  | { kind: 'media'; initUrl: string | null; segmentUrls: string[] };

function parseM3u8(m3u8Text: string, playlistUrl: string): ParsedPlaylist {
  const base = new URL(playlistUrl);
  const lines = m3u8Text.split(/\r?\n/).map((line) => line.trim());
  if (lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'))) {
    const variants: Array<{ url: string; bandwidth: number; order: number }> = [];
    let pendingBandwidth: number | null = null;
    let order = 0;
    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const m = /BANDWIDTH=(\d+)/i.exec(line);
        pendingBandwidth = m?.[1] ? Number.parseInt(m[1], 10) : 0;
        continue;
      }
      if (line.startsWith('#')) continue;
      if (pendingBandwidth !== null) {
        variants.push({
          url: new URL(line, base).toString(),
          bandwidth: pendingBandwidth,
          order: order++,
        });
        pendingBandwidth = null;
      }
    }
    variants.sort((a, b) => b.bandwidth - a.bandwidth || a.order - b.order);
    return { kind: 'master', variantUrls: variants.map((v) => v.url) };
  }
  let initUrl: string | null = null;
  const segmentUrls: string[] = [];
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = /URI="([^"]+)"/.exec(line);
      if (m?.[1] && !initUrl) initUrl = new URL(m[1], base).toString();
      continue;
    }
    if (line.startsWith('#')) continue;
    segmentUrls.push(new URL(line, base).toString());
  }
  return { kind: 'media', initUrl, segmentUrls };
}

async function fetchHlsText(url: string, userAgent: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': userAgent } });
  if (!res.ok) throw new ProxyHttpError(502, 'UPSTREAM_STREAM_ERROR', `HLS playlist HTTP ${res.status}`);
  return res.text();
}

async function fetchHlsSegment(url: string, userAgent: string): Promise<Buffer> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': userAgent } });
      if (!res.ok) throw new ProxyHttpError(502, 'UPSTREAM_STREAM_ERROR', `HLS segment HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function assembleHls(playlistUrl: string, userAgent: string): Promise<string> {
  let text = await fetchHlsText(playlistUrl, userAgent);
  let parsed = parseM3u8(text, playlistUrl);
  if (parsed.kind === 'master') {
    const variantUrl = parsed.variantUrls[0];
    if (!variantUrl) throw new ProxyHttpError(404, 'UPSTREAM_STREAM_ERROR', 'HLS master playlist has no variants');
    text = await fetchHlsText(variantUrl, userAgent);
    parsed = parseM3u8(text, variantUrl);
  }
  if (parsed.kind !== 'media') throw new ProxyHttpError(404, 'UPSTREAM_STREAM_ERROR', 'HLS variant did not resolve to media playlist');
  const urls: string[] = [];
  if (parsed.initUrl) urls.push(parsed.initUrl);
  urls.push(...parsed.segmentUrls);
  if (urls.length === 0) throw new ProxyHttpError(404, 'UPSTREAM_STREAM_ERROR', 'HLS playlist has no segments');

  const buffers = new Array<Buffer>(urls.length);
  let nextIdx = 0;
  const workers = Math.min(8, urls.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIdx < urls.length) {
        const idx = nextIdx++;
        buffers[idx] = await fetchHlsSegment(urls[idx]!, userAgent);
      }
    }),
  );
  const dir = path.join(os.tmpdir(), 'spotibai-dev-hls');
  await fs.promises.mkdir(dir, { recursive: true });
  const hash = crypto.createHash('sha1').update(playlistUrl).digest('hex').slice(0, 16);
  const filePath = path.join(dir, `${hash}.m4a`);
  await fs.promises.writeFile(filePath, Buffer.concat(buffers));
  return filePath;
}

function streamFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  contentType: string,
  metaHeaders: Record<string, string>,
): void {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  writeCors(res);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-cache');
  for (const [key, value] of Object.entries(metaHeaders)) res.setHeader(key, value);

  const rangeHeader = req.headers.range;
  let start = 0;
  let end = total - 1;
  let status = 200;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${total}`);
      res.end();
      return;
    }
    start = match[1] ? Number.parseInt(match[1], 10) : 0;
    end = match[2] ? Math.min(total - 1, Number.parseInt(match[2], 10)) : total - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${total}`);
      res.end();
      return;
    }
    status = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  }
  res.statusCode = status;
  res.setHeader('Content-Length', String(end - start + 1));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

async function pipeWebStream(
  res: ServerResponse,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (!res.write(value)) {
          await new Promise<void>((resolve) => res.once('drain', () => resolve()));
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    if (!res.writableEnded) res.end();
  }
}

function buildMetaHeaders(stream: ResolvedStream): Record<string, string> {
  const headers: Record<string, string> = {};
  if (stream.codec) headers['X-Audio-Codec'] = stream.codec;
  if (typeof stream.bitrateKbps === 'number') headers['X-Audio-Bitrate'] = String(stream.bitrateKbps);
  if (typeof stream.sampleRate === 'number') headers['X-Audio-Sample-Rate'] = String(stream.sampleRate);
  if (typeof stream.itag === 'number') headers['X-Audio-Itag'] = String(stream.itag);
  if (typeof stream.loudnessDb === 'number') headers['X-Audio-Loudness-Db'] = String(stream.loudnessDb);
  return headers;
}

export function reZeroMobileDevProxy(): Plugin {
  return {
    name: 're-zero-mobile-dev-proxy',
    apply: 'serve',
    configureServer(server) {
      const clients = new Set<ServerResponse>();
      const pending = new Map<string, PendingResolution>();
      const streamCache = new Map<string, { stream: ResolvedStream; cachedAt: number }>();
      const hlsCache = new Map<string, string>();
      let resolveSeq = 0;

      const rejectAllPending = (reason: string) => {
        for (const [id, entry] of pending) {
          pending.delete(id);
          entry.reject(new ProxyHttpError(503, 'AUDIO_STREAM_RESOLVE_FAILED', reason));
        }
      };

      const requestResolution = (params: Record<string, string>): Promise<ResolvedStream> => {
        if (clients.size === 0) {
          return Promise.reject(
            new ProxyHttpError(
              503,
              'AUDIO_STREAM_RESOLVE_FAILED',
              'No mobile page is connected to resolve audio streams (open the app with ?mobile=1).',
            ),
          );
        }
        const requestId = `r${++resolveSeq}-${Date.now()}`;
        return new Promise<ResolvedStream>((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(requestId);
            reject(new ProxyHttpError(504, 'AUDIO_STREAM_RESOLVE_FAILED', 'Audio stream resolution timed out'));
          }, RESOLVE_TIMEOUT_MS);
          pending.set(requestId, {
            resolve: (stream) => {
              clearTimeout(timer);
              resolve(stream);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          const event = `event: resolve\ndata: ${JSON.stringify({ requestId, params })}\n\n`;
          for (const client of clients) {
            try {
              client.write(event);
            } catch {
              // ignore broken SSE client
            }
          }
        });
      };

      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url || '/';
        if (
          !rawUrl.startsWith('/__rezero_mobile/') &&
          !rawUrl.startsWith('/api/audio/stream') &&
          !rawUrl.startsWith('/api/fetch') &&
          !rawUrl.startsWith('/api/offline/') &&
          !rawUrl.startsWith('/api/bg/') &&
          !rawUrl.startsWith('/api/rust/')
        ) {
          next();
          return;
        }
        const url = new URL(rawUrl, 'http://127.0.0.1');
        const pathname = url.pathname;

        // CORS-free HTTP relay for the in-WebView mobile engine (mirrors the native proxy).
        if (pathname === '/api/fetch') {
          if (req.method === 'OPTIONS') {
            writeCors(res);
            res.statusCode = 204;
            res.end();
            return;
          }
          if (req.method !== 'POST') {
            sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
            return;
          }
          void (async () => {
            try {
              const payload = JSON.parse(await readBody(req)) as {
                url?: string;
                method?: string;
                headers?: Record<string, string>;
                body?: string | null;
              };
              if (!payload.url) {
                sendError(res, 400, 'BAD_REQUEST', 'url is required');
                return;
              }
              const upstreamHeaders: Record<string, string> = { ...(payload.headers ?? {}) };
              if (!Object.keys(upstreamHeaders).some((k) => k.toLowerCase() === 'user-agent')) {
                upstreamHeaders['User-Agent'] = DEFAULT_UA;
              }
              const method = (payload.method || 'GET').toUpperCase();
              const upstream = await fetch(payload.url, {
                method,
                headers: upstreamHeaders,
                body: method === 'GET' || method === 'HEAD' ? undefined : (payload.body ?? undefined),
                redirect: 'follow',
              });
              const bodyBuf = Buffer.from(await upstream.arrayBuffer());
              const headers: Record<string, string> = {};
              upstream.headers.forEach((value, key) => {
                if (key === 'content-encoding' || key === 'content-length' || key === 'transfer-encoding') return;
                headers[key] = value;
              });
              sendJson(res, 200, {
                status: upstream.status,
                headers,
                bodyBase64: bodyBuf.toString('base64'),
              });
            } catch (err) {
              sendError(
                res,
                502,
                'FETCH_PROXY_ERROR',
                err instanceof Error ? err.message : 'Fetch failed',
              );
            }
          })();
          return;
        }

        if (pathname === '/__rezero_mobile/events' && req.method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          res.write(': connected\n\n');
          clients.add(res);
          const ping = setInterval(() => {
            try {
              res.write(': ping\n\n');
            } catch {
              // ignore
            }
          }, 15_000);
          req.on('close', () => {
            clearInterval(ping);
            clients.delete(res);
            if (clients.size === 0) {
              rejectAllPending('Mobile page disconnected while resolving audio stream');
            }
          });
          return;
        }

        if (pathname === '/__rezero_mobile/resolve-result' && req.method === 'POST') {
          void (async () => {
            try {
              const body = JSON.parse(await readBody(req)) as {
                requestId?: string;
                ok?: boolean;
                stream?: ResolvedStream;
                errorCode?: string;
                errorMessage?: string;
              };
              const waiter = body.requestId ? pending.get(body.requestId) : undefined;
              if (waiter && body.requestId) {
                pending.delete(body.requestId);
                if (body.ok && body.stream) {
                  waiter.resolve(body.stream);
                } else {
                  waiter.reject(
                    new ProxyHttpError(
                      503,
                      body.errorCode || 'AUDIO_STREAM_RESOLVE_FAILED',
                      body.errorMessage || 'Could not resolve direct audio stream.',
                    ),
                  );
                }
              }
              sendJson(res, 200, { ok: true });
            } catch (err) {
              sendError(res, 400, 'BAD_REQUEST', err instanceof Error ? err.message : 'Bad request');
            }
          })();
          return;
        }

        if (pathname === '/api/rust/health' && req.method === 'GET') {
          let activeMeta: { fileName?: string; sizeBytes?: number } | null = null;
          try {
            if (fs.existsSync(DEV_LIVE_BG_MANIFEST)) {
              activeMeta = JSON.parse(fs.readFileSync(DEV_LIVE_BG_MANIFEST, 'utf8'));
            }
          } catch {
            // ignore
          }
          sendJson(res, 200, {
            engine: 'dev-proxy',
            version: '0.1.0-dev',
            port: Number(url.port) || 5173,
            uptimeMs: Math.round(process.uptime() * 1000),
            activeStreams: 0,
            streamCacheEntries: streamCache.size,
            hlsCacheBytes: 0,
            hlsCacheEntries: hlsCache.size,
            liveBgFileName: activeMeta?.fileName ?? null,
            liveBgBytes: activeMeta?.sizeBytes ?? 0,
            totalBytesProxied: 0,
          });
          return;
        }

        if (pathname === '/api/bg/meta' && req.method === 'GET') {
          try {
            if (fs.existsSync(DEV_LIVE_BG_MANIFEST)) {
              const meta = JSON.parse(fs.readFileSync(DEV_LIVE_BG_MANIFEST, 'utf8')) as { fileName?: string };
              if (meta.fileName && fs.existsSync(path.join(DEV_LIVE_BG_DIR, meta.fileName))) {
                sendJson(res, 200, { active: meta });
                return;
              }
            }
          } catch {
            // ignore
          }
          sendJson(res, 200, { active: null });
          return;
        }

        if (pathname === '/api/bg/live' && (req.method === 'DELETE' || req.method === 'OPTIONS')) {
          if (req.method === 'OPTIONS') {
            writeCors(res);
            res.statusCode = 204;
            res.end();
            return;
          }
          try {
            if (fs.existsSync(DEV_LIVE_BG_DIR)) {
              for (const entry of fs.readdirSync(DEV_LIVE_BG_DIR)) {
                fs.rmSync(path.join(DEV_LIVE_BG_DIR, entry), { force: true });
              }
            }
          } catch {
            // ignore
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/api/bg/upload' && (req.method === 'POST' || req.method === 'OPTIONS')) {
          if (req.method === 'OPTIONS') {
            writeCors(res);
            res.statusCode = 204;
            res.end();
            return;
          }
          void (async () => {
            try {
              const chunks: Buffer[] = [];
              let total = 0;
              await new Promise<void>((resolve, reject) => {
                req.on('data', (chunk: Buffer) => {
                  total += chunk.length;
                  if (total > MAX_DEV_LIVE_BG_BYTES) {
                    reject(new Error('Background file exceeds 100 MB limit.'));
                    req.destroy();
                    return;
                  }
                  chunks.push(chunk);
                });
                req.on('end', () => resolve());
                req.on('error', reject);
              });
              const data = Buffer.concat(chunks);
              const magic = detectDevMediaMagic(data.subarray(0, 4096));
              if (!magic) {
                sendError(res, 400, 'LIVE_BG_IMPORT_ERROR', 'Unsupported file format (MP4, WebM, GIF, WebP, PNG, or JPEG required).');
                return;
              }
              fs.mkdirSync(DEV_LIVE_BG_DIR, { recursive: true });
              const digest = crypto.createHash('sha256').update(data).digest('hex').slice(0, 12);
              const fileName = `bg-${digest}.${magic.ext}`;
              for (const entry of fs.readdirSync(DEV_LIVE_BG_DIR)) {
                if (entry.startsWith('bg-') && entry !== fileName) {
                  fs.rmSync(path.join(DEV_LIVE_BG_DIR, entry), { force: true });
                }
              }
              fs.writeFileSync(path.join(DEV_LIVE_BG_DIR, fileName), data);
              const meta = {
                fileName,
                mime: magic.mime,
                mediaType: magic.mediaType,
                sizeBytes: data.length,
                updatedAtMs: Date.now(),
                animated: magic.animated,
              };
              fs.writeFileSync(DEV_LIVE_BG_MANIFEST, JSON.stringify(meta, null, 2));
              sendJson(res, 200, { ok: true, ...meta, url: `/api/bg/live/${fileName}` });
            } catch (err) {
              sendError(res, 400, 'LIVE_BG_IMPORT_ERROR', err instanceof Error ? err.message : 'Upload failed');
            }
          })();
          return;
        }

        if (pathname.startsWith('/api/bg/live/')) {
          if (req.method === 'OPTIONS') {
            writeCors(res);
            res.statusCode = 204;
            res.end();
            return;
          }
          const rawName = decodeURIComponent(pathname.slice('/api/bg/live/'.length));
          if (!rawName || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
            sendError(res, 400, 'INVALID_BG_NAME', 'Invalid background file name');
            return;
          }
          const filePath = path.join(DEV_LIVE_BG_DIR, rawName);
          if (!fs.existsSync(filePath)) {
            sendError(res, 404, 'NOT_FOUND', 'Live background not found');
            return;
          }
          streamFile(req, res, filePath, guessDevBgMime(rawName), {});
          return;
        }

        if (pathname === '/api/offline/tracks') {
          if (req.method === 'OPTIONS') {
            writeCors(res);
            res.statusCode = 204;
            res.end();
            return;
          }
          if (req.method === 'GET') {
            const records = readDevOfflineIndex().filter((r) =>
              fs.existsSync(path.join(DEV_OFFLINE_DIR, r.fileName)),
            );
            const totalBytes = records.reduce((acc, r) => acc + (r.sizeBytes || 0), 0);
            sendJson(res, 200, {
              tracks: records.map((r) => ({
                ...r,
                offlineArtworkUrl: r.artworkFileName ? `/api/offline/art/${r.artworkFileName}` : null,
              })),
              totalBytes,
            });
            return;
          }
          if (req.method === 'DELETE') {
            try {
              if (fs.existsSync(DEV_OFFLINE_DIR)) {
                for (const entry of fs.readdirSync(DEV_OFFLINE_DIR)) {
                  if (entry.startsWith('song-') || entry.startsWith('art-')) {
                    fs.rmSync(path.join(DEV_OFFLINE_DIR, entry), { force: true });
                  }
                }
              }
              writeDevOfflineIndex([]);
            } catch {
              // ignore
            }
            sendJson(res, 200, { deleted: true, count: 0 });
            return;
          }
        }

        if (pathname === '/api/offline/meta' && req.method === 'GET') {
          const hit = findDevOfflineTrack(
            url.searchParams.get('identifier') ?? '',
            url.searchParams.get('uri') ?? '',
          );
          if (hit) {
            sendJson(res, 200, {
              found: true,
              cacheKey: hit.rec.cacheKey,
              codec: hit.rec.codec ?? null,
              bitrateKbps: hit.rec.bitrateKbps ?? null,
              sampleRate: hit.rec.sampleRate ?? null,
              itag: hit.rec.itag ?? null,
              loudnessDb: hit.rec.loudnessDb ?? null,
              contentLength: hit.rec.sizeBytes,
            });
          } else {
            sendJson(res, 200, { found: false });
          }
          return;
        }

        if (pathname.startsWith('/api/offline/tracks/') && (req.method === 'DELETE' || req.method === 'OPTIONS')) {
          if (req.method === 'OPTIONS') {
            writeCors(res);
            res.statusCode = 204;
            res.end();
            return;
          }
          const key = decodeURIComponent(pathname.slice('/api/offline/tracks/'.length));
          const records = readDevOfflineIndex();
          const kept: DevOfflineRecord[] = [];
          let deleted = false;
          for (const rec of records) {
            if (rec.cacheKey === key || rec.track.identifier === key) {
              deleted = true;
              fs.rmSync(path.join(DEV_OFFLINE_DIR, rec.fileName), { force: true });
              if (rec.artworkFileName) {
                fs.rmSync(path.join(DEV_OFFLINE_DIR, rec.artworkFileName), { force: true });
              }
            } else {
              kept.push(rec);
            }
          }
          if (deleted) writeDevOfflineIndex(kept);
          sendJson(res, 200, { deleted });
          return;
        }

        if (pathname.startsWith('/api/offline/art/')) {
          const name = decodeURIComponent(pathname.slice('/api/offline/art/'.length));
          if (!name.startsWith('art-') || name.includes('/') || name.includes('..')) {
            sendError(res, 400, 'INVALID_ART_NAME', 'Invalid art name');
            return;
          }
          const fp = path.join(DEV_OFFLINE_DIR, name);
          if (!fs.existsSync(fp)) {
            sendError(res, 404, 'NOT_FOUND', 'Artwork not found');
            return;
          }
          streamFile(req, res, fp, guessDevBgMime(name), {});
          return;
        }

        if (pathname === '/api/offline/download' && (req.method === 'POST' || req.method === 'OPTIONS')) {
          if (req.method === 'OPTIONS') {
            writeCors(res);
            res.statusCode = 204;
            res.end();
            return;
          }
          void (async () => {
            try {
              const payload = JSON.parse(await readBody(req)) as {
                track?: Record<string, unknown>;
                params?: Record<string, string>;
              };
              const track = payload.track ?? {};
              const identifier = typeof track.identifier === 'string' ? track.identifier : '';
              const uri = typeof track.uri === 'string' ? track.uri : '';
              const existing = findDevOfflineTrack(identifier, uri);
              if (existing) {
                sendJson(res, 200, {
                  ...existing.rec,
                  offlineArtworkUrl: existing.rec.artworkFileName
                    ? `/api/offline/art/${existing.rec.artworkFileName}`
                    : null,
                });
                return;
              }
              const params: Record<string, string> = { ...(payload.params ?? {}) };
              if (identifier && !params.identifier) params.identifier = identifier;
              if (uri && !params.uri) params.uri = uri;
              const stream = await requestResolution(params);
              const userAgent = stream.userAgent || DEFAULT_UA;
              fs.mkdirSync(DEV_OFFLINE_DIR, { recursive: true });
              const digest = crypto.createHash('sha256').update(identifier || uri).digest('hex').slice(0, 20);
              const cacheKey = `song-${digest}`;
              let fileName = `${cacheKey}.webm`;
              let contentType = stream.contentType || 'audio/webm';
              if (stream.isHls || /\.m3u8(\?|$)/i.test(stream.url)) {
                const assembled = await assembleHls(stream.url, userAgent);
                fileName = `${cacheKey}.m4a`;
                contentType = 'audio/mp4';
                await fs.promises.copyFile(assembled, path.join(DEV_OFFLINE_DIR, fileName));
              } else {
                const upstream = await fetch(stream.url, {
                  headers: { ...(stream.headers ?? {}), 'User-Agent': userAgent },
                  redirect: 'follow',
                });
                if (!upstream.ok) {
                  throw new ProxyHttpError(502, 'OFFLINE_DOWNLOAD_FAILED', `Upstream HTTP ${upstream.status}`);
                }
                contentType = upstream.headers.get('content-type') || contentType;
                const ext = contentType.includes('mp4') ? 'm4a' : contentType.includes('mpeg') ? 'mp3' : 'webm';
                fileName = `${cacheKey}.${ext}`;
                const buf = Buffer.from(await upstream.arrayBuffer());
                await fs.promises.writeFile(path.join(DEV_OFFLINE_DIR, fileName), buf);
              }
              const stat = fs.statSync(path.join(DEV_OFFLINE_DIR, fileName));
              const now = Date.now();
              const record: DevOfflineRecord = {
                cacheKey,
                fileName,
                artworkFileName: null,
                contentType,
                codec: stream.codec ?? null,
                bitrateKbps: stream.bitrateKbps ?? null,
                sampleRate: stream.sampleRate ?? null,
                itag: stream.itag ?? null,
                loudnessDb: stream.loudnessDb ?? null,
                sizeBytes: stat.size,
                cachedAtMs: now,
                lastAccessedAtMs: now,
                track,
              };
              const list = readDevOfflineIndex().filter((r) => r.cacheKey !== cacheKey);
              list.unshift(record);
              writeDevOfflineIndex(list);
              sendJson(res, 200, { ...record, offlineArtworkUrl: null });
            } catch (err) {
              sendError(
                res,
                err instanceof ProxyHttpError ? err.status : 502,
                err instanceof ProxyHttpError ? err.code : 'OFFLINE_DOWNLOAD_FAILED',
                err instanceof Error ? err.message : 'Offline download failed',
              );
            }
          })();
          return;
        }

        if (pathname === '/api/audio/stream') {
          if (req.method === 'OPTIONS') {
            writeCors(res);
            res.statusCode = 204;
            res.end();
            return;
          }
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
            return;
          }
          const q = url.searchParams;
          const params: Record<string, string> = {};
          q.forEach((value, key) => {
            if (key !== 'token' && value !== '') params[key] = value;
          });
          if (!params.identifier && !params.uri) {
            sendError(res, 400, 'INVALID_STREAM_TARGET', 'Provide a valid identifier or uri to stream.');
            return;
          }
          const cacheKey = `${params.identifier ?? ''}|${params.uri ?? ''}|${params.prefer ?? 'opus'}|${params.source ?? ''}`;
          const offlineHit = findDevOfflineTrack(params.identifier ?? '', params.uri ?? '');
          if (offlineHit) {
            const metaHeaders: Record<string, string> = { 'X-Audio-Offline': '1' };
            if (offlineHit.rec.codec) metaHeaders['X-Audio-Codec'] = offlineHit.rec.codec;
            if (typeof offlineHit.rec.bitrateKbps === 'number') {
              metaHeaders['X-Audio-Bitrate'] = String(offlineHit.rec.bitrateKbps);
            }
            streamFile(req, res, offlineHit.filePath, offlineHit.rec.contentType, metaHeaders);
            return;
          }
          const forceRefresh = params.refresh === '1' || params.refresh === 'true';
          if (forceRefresh) streamCache.delete(cacheKey);

          void (async () => {
            try {
              let cached = forceRefresh ? undefined : streamCache.get(cacheKey);
              if (cached && (cached.stream.expiresAt ?? cached.cachedAt + STREAM_TTL_MS) <= Date.now()) {
                streamCache.delete(cacheKey);
                cached = undefined;
              }
              let stream: ResolvedStream;
              if (cached) {
                stream = cached.stream;
              } else {
                stream = await requestResolution(params);
                if (!stream || typeof stream.url !== 'string' || !stream.url) {
                  throw new ProxyHttpError(503, 'AUDIO_STREAM_RESOLVE_FAILED', 'Resolved stream was empty');
                }
                const expiresAt = Math.min(
                  Date.now() + STREAM_TTL_MS,
                  typeof stream.expiresAt === 'number' && stream.expiresAt > 0 ? stream.expiresAt : Date.now() + STREAM_TTL_MS,
                );
                stream = { ...stream, expiresAt };
                streamCache.set(cacheKey, { stream, cachedAt: Date.now() });
              }

              const userAgent = stream.userAgent || DEFAULT_UA;
              const metaHeaders = buildMetaHeaders(stream);
              const contentType = stream.contentType || 'audio/webm';

              if (stream.isHls || /\.m3u8(\?|$)/i.test(stream.url)) {
                let filePath = forceRefresh ? undefined : hlsCache.get(cacheKey);
                if (!filePath || !fs.existsSync(filePath)) {
                  filePath = await assembleHls(stream.url, userAgent);
                  hlsCache.set(cacheKey, filePath);
                  metaHeaders['X-Audio-Codec'] = metaHeaders['X-Audio-Codec'] || 'AAC';
                }
                streamFile(req, res, filePath, contentType || 'audio/mp4', metaHeaders);
                return;
              }

              const upstreamHeaders: Record<string, string> = {
                ...(stream.headers ?? {}),
                'User-Agent': userAgent,
                Accept: '*/*',
                'Accept-Language': 'en-US,en;q=0.9',
              };
              if (req.headers.range) upstreamHeaders.Range = req.headers.range;
              const controller = new AbortController();
              req.on('close', () => {
                if (!res.writableEnded) controller.abort();
              });
              const upstream = await fetch(stream.url, {
                headers: upstreamHeaders,
                redirect: 'follow',
                signal: controller.signal,
              });
              if (!res.headersSent) {
                writeCors(res);
                res.statusCode = upstream.status;
                res.setHeader(
                  'Content-Type',
                  upstream.headers.get('content-type') || contentType,
                );
                res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
                res.setHeader('Cache-Control', 'no-cache');
                const contentLength = upstream.headers.get('content-length');
                const contentRange = upstream.headers.get('content-range');
                if (contentLength) res.setHeader('Content-Length', contentLength);
                if (contentRange) res.setHeader('Content-Range', contentRange);
                for (const [key, value] of Object.entries(metaHeaders)) res.setHeader(key, value);
              }
              if (req.method === 'HEAD' || !upstream.body) {
                res.end();
                return;
              }
              await pipeWebStream(res, upstream.body);
            } catch (err) {
              if (res.headersSent) {
                res.destroy();
                return;
              }
              if (err instanceof ProxyHttpError) {
                sendError(res, err.status, err.code, err.message);
              } else if ((err as Error)?.name === 'AbortError') {
                res.destroy();
              } else {
                server.config.logger.warn(
                  `[mobile-dev-proxy] Stream failed: ${err instanceof Error ? err.message : String(err)}`,
                );
                sendError(
                  res,
                  502,
                  'AUDIO_STREAM_RESOLVE_FAILED',
                  err instanceof Error ? err.message : 'Upstream stream error',
                );
              }
            }
          })();
          return;
        }

        next();
      });

      server.httpServer?.on('close', () => {
        rejectAllPending('Dev server closing');
        for (const client of clients) {
          try {
            client.end();
          } catch {
            // ignore
          }
        }
        clients.clear();
      });
    },
  };
}
