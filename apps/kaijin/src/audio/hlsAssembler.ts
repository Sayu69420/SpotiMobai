import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../utils/logger.js';

const log = createLogger('audio:hls-assembler');

const DEFAULT_CONCURRENCY = 10;
const DEFAULT_MAX_MEMORY_ENTRIES = 3;
const DEFAULT_MAX_MEMORY_BYTES = 48 * 1024 * 1024; // 48 MB (~40 min at 160 kbps)
const DEFAULT_MAX_FILE_ENTRIES = 2;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SEGMENT_TIMEOUT_MS = 12_000;
const LARGE_PLAYLIST_SEGMENT_THRESHOLD = 240;
const ABORT_IF_ORPHANED_SEGMENT_THRESHOLD = 120;
const FILE_BATCH_SIZE = 8;

export type ParsedHlsPlaylist =
  | {
      kind: 'master';
      variantUrls: string[];
    }
  | {
      kind: 'media';
      initUrl: string | null;
      segmentUrls: string[];
      totalDurationSec: number;
    };

export type HlsAssembledAsset =
  | {
      storage: 'memory';
      buffer: Buffer;
      totalBytes: number;
      contentType: string;
      createdAt: number;
      lastAccessAt: number;
    }
  | {
      storage: 'file';
      filePath: string;
      totalBytes: number;
      contentType: string;
      createdAt: number;
      lastAccessAt: number;
    };

export interface HlsAssemblerOptions {
  fetchImpl?: typeof fetch;
  concurrency?: number;
  maxMemoryEntries?: number;
  maxMemoryBytes?: number;
  maxFileEntries?: number;
  ttlMs?: number;
  segmentTimeoutMs?: number;
  tempDir?: string;
}

export interface HlsAssembleRequestOptions {
  userAgent: string;
  contentType: string;
  signal?: AbortSignal;
  forceRefresh?: boolean;
}

export class HlsUpstreamError extends Error {
  readonly httpStatus: number;

  constructor(message: string, httpStatus: number) {
    super(message);
    this.name = 'HlsUpstreamError';
    this.httpStatus = httpStatus;
  }
}

interface InFlightAssembly {
  promise: Promise<HlsAssembledAsset>;
  controller: AbortController;
  waiters: number;
  segmentCount: number;
}

/**
 * Parses an HLS (m3u8) playlist into either a master variant list (ordered highest bandwidth first)
 * or a media playlist with optional `#EXT-X-MAP` init segment, ordered media segment URLs, and summed `#EXTINF` duration.
 */
export function parseHlsPlaylist(m3u8Text: string, playlistUrl: string): ParsedHlsPlaylist {
  const base = new URL(playlistUrl);
  const lines = m3u8Text.split(/\r?\n/).map((line) => line.trim());

  const hasStreamInf = lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'));
  if (hasStreamInf) {
    const variants: Array<{ url: string; bandwidth: number; order: number }> = [];
    let pendingBandwidth: number | null = null;
    let order = 0;

    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
        pendingBandwidth = bwMatch?.[1] ? Number.parseInt(bwMatch[1], 10) : 0;
        continue;
      }
      if (line.startsWith('#')) continue;
      if (pendingBandwidth !== null) {
        variants.push({
          url: new URL(line, base).toString(),
          bandwidth: Number.isFinite(pendingBandwidth) ? pendingBandwidth : 0,
          order: order++,
        });
        pendingBandwidth = null;
      }
    }

    variants.sort((a, b) => b.bandwidth - a.bandwidth || a.order - b.order);
    return {
      kind: 'master',
      variantUrls: variants.map((v) => v.url),
    };
  }

  let initUrl: string | null = null;
  const segmentUrls: string[] = [];
  let totalDurationSec = 0;

  for (const line of lines) {
    if (!line) continue;

    if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = /URI="([^"]+)"/.exec(line);
      if (uriMatch?.[1] && !initUrl) {
        initUrl = new URL(uriMatch[1], base).toString();
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const durRaw = line.slice('#EXTINF:'.length).split(',')[0]?.trim();
      const dur = durRaw ? Number.parseFloat(durRaw) : NaN;
      if (Number.isFinite(dur) && dur > 0) {
        totalDurationSec += dur;
      }
      continue;
    }

    if (line.startsWith('#')) continue;
    segmentUrls.push(new URL(line, base).toString());
  }

  return {
    kind: 'media',
    initUrl,
    segmentUrls,
    totalDurationSec,
  };
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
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

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('Aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Assembles segmented HLS audio streams (e.g. SoundCloud fMP4 AAC `init.mp4` + `data*.m4s`)
 * into a complete byte-addressable asset so Chromium `<audio>` receives `Accept-Ranges: bytes`,
 * exact `Content-Length`, and HTTP `206 Partial Content` (enabling full-track duration and instant seeking).
 */
export class HlsAssembler {
  private readonly fetchImpl: typeof fetch;
  private readonly concurrency: number;
  private readonly maxMemoryEntries: number;
  private readonly maxMemoryBytes: number;
  private readonly maxFileEntries: number;
  private readonly ttlMs: number;
  private readonly segmentTimeoutMs: number;
  private readonly tempDir: string;

  private readonly cache = new Map<string, HlsAssembledAsset>();
  private readonly inFlight = new Map<string, InFlightAssembly>();
  private disposed = false;

  constructor(options: HlsAssemblerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
    this.maxMemoryEntries = Math.max(1, options.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES);
    this.maxMemoryBytes = Math.max(1024 * 1024, options.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES);
    this.maxFileEntries = Math.max(1, options.maxFileEntries ?? DEFAULT_MAX_FILE_ENTRIES);
    this.ttlMs = Math.max(5_000, options.ttlMs ?? DEFAULT_TTL_MS);
    this.segmentTimeoutMs = Math.max(1_000, options.segmentTimeoutMs ?? DEFAULT_SEGMENT_TIMEOUT_MS);
    this.tempDir =
      options.tempDir ?? path.join(os.tmpdir(), `spotibai-hls-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  }

  async getOrAssemble(
    cacheKey: string,
    playlistUrl: string,
    opts: HlsAssembleRequestOptions,
  ): Promise<HlsAssembledAsset> {
    if (this.disposed) {
      throw new Error('HlsAssembler has been disposed');
    }

    if (opts.forceRefresh) {
      this.evict(cacheKey);
    } else {
      const cached = this.getFreshCached(cacheKey);
      if (cached) {
        cached.lastAccessAt = Date.now();
        return cached;
      }
    }

    let entry = this.inFlight.get(cacheKey);
    if (!entry) {
      const controller = new AbortController();
      const newEntry: InFlightAssembly = {
        controller,
        waiters: 0,
        segmentCount: 0,
        promise: Promise.resolve() as unknown as Promise<HlsAssembledAsset>,
      };
      newEntry.promise = this.assembleInternal(cacheKey, playlistUrl, opts, newEntry).finally(() => {
        if (this.inFlight.get(cacheKey) === newEntry) {
          this.inFlight.delete(cacheKey);
        }
      });
      // Prevent unhandled rejection if all waiters detach before settlement
      newEntry.promise.catch(() => undefined);
      this.inFlight.set(cacheKey, newEntry);
      entry = newEntry;
    }

    entry.waiters += 1;
    let decremented = false;
    const releaseWaiter = () => {
      if (decremented) return;
      decremented = true;
      entry!.waiters = Math.max(0, entry!.waiters - 1);
      if (
        entry!.waiters === 0 &&
        entry!.segmentCount > ABORT_IF_ORPHANED_SEGMENT_THRESHOLD &&
        !entry!.controller.signal.aborted
      ) {
        entry!.controller.abort(new Error('All HLS waiters disconnected'));
      }
    };

    try {
      const asset = await raceWithSignal(entry.promise, opts.signal);
      asset.lastAccessAt = Date.now();
      return asset;
    } finally {
      releaseWaiter();
    }
  }

  evict(cacheKey: string): void {
    const existing = this.cache.get(cacheKey);
    if (existing) {
      this.cache.delete(cacheKey);
      this.removeAssetFile(existing);
    }
    const flight = this.inFlight.get(cacheKey);
    if (flight) {
      this.inFlight.delete(cacheKey);
      if (!flight.controller.signal.aborted) {
        flight.controller.abort(new Error('Evicted'));
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const flight of this.inFlight.values()) {
      if (!flight.controller.signal.aborted) {
        flight.controller.abort(new Error('Disposed'));
      }
    }
    this.inFlight.clear();
    for (const asset of this.cache.values()) {
      this.removeAssetFile(asset);
    }
    this.cache.clear();
    try {
      if (fs.existsSync(this.tempDir)) {
        fs.rmSync(this.tempDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore temp cleanup failure on exit
    }
  }

  private getFreshCached(cacheKey: string): HlsAssembledAsset | null {
    const existing = this.cache.get(cacheKey);
    if (!existing) return null;
    if (Date.now() - existing.createdAt > this.ttlMs) {
      this.cache.delete(cacheKey);
      this.removeAssetFile(existing);
      return null;
    }
    if (existing.storage === 'file' && !fs.existsSync(existing.filePath)) {
      this.cache.delete(cacheKey);
      return null;
    }
    return existing;
  }

  private async fetchPlaylistText(
    url: string,
    userAgent: string,
    signal: AbortSignal,
  ): Promise<string> {
    const res = await this.fetchImpl(url, {
      headers: { 'User-Agent': userAgent },
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.segmentTimeoutMs)]),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new HlsUpstreamError(`Upstream HLS playlist returned HTTP ${res.status}`, res.status);
    }
    return res.text();
  }

  private async fetchSegmentWithRetry(
    url: string,
    userAgent: string,
    signal: AbortSignal,
  ): Promise<Buffer> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal.aborted) {
        throw signal.reason ?? new Error('Aborted');
      }
      try {
        const res = await this.fetchImpl(url, {
          headers: { 'User-Agent': userAgent },
          signal: AbortSignal.any([signal, AbortSignal.timeout(this.segmentTimeoutMs)]),
        });
        if (res.status === 403 || res.status === 410) {
          await res.body?.cancel().catch(() => undefined);
          throw new HlsUpstreamError(`Upstream HLS segment returned HTTP ${res.status}`, res.status);
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new HlsUpstreamError(`Upstream HLS segment returned HTTP ${res.status}`, res.status);
        }
        const ab = await res.arrayBuffer();
        return Buffer.from(ab);
      } catch (err) {
        if (err instanceof HlsUpstreamError && (err.httpStatus === 403 || err.httpStatus === 410)) {
          throw err;
        }
        if (signal.aborted) {
          throw err;
        }
        lastErr = err;
        if (attempt === 0) {
          await delayWithSignal(200, signal);
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private async assembleInternal(
    cacheKey: string,
    playlistUrl: string,
    opts: HlsAssembleRequestOptions,
    flight: InFlightAssembly,
  ): Promise<HlsAssembledAsset> {
    const signal = flight.controller.signal;
    const m3u8Text = await this.fetchPlaylistText(playlistUrl, opts.userAgent, signal);
    let parsed = parseHlsPlaylist(m3u8Text, playlistUrl);

    if (parsed.kind === 'master') {
      const variantUrl = parsed.variantUrls[0];
      if (!variantUrl) {
        throw new Error('HLS master playlist contained no variant streams');
      }
      const variantText = await this.fetchPlaylistText(variantUrl, opts.userAgent, signal);
      parsed = parseHlsPlaylist(variantText, variantUrl);
      if (parsed.kind !== 'media') {
        throw new Error('HLS variant playlist did not resolve to a media playlist');
      }
    }

    const orderedUrls: string[] = [];
    if (parsed.initUrl) {
      orderedUrls.push(parsed.initUrl);
    }
    orderedUrls.push(...parsed.segmentUrls);
    if (orderedUrls.length === 0) {
      throw new Error('HLS playlist contained no playable audio segments');
    }

    flight.segmentCount = orderedUrls.length;

    let asset: HlsAssembledAsset;
    if (orderedUrls.length > LARGE_PLAYLIST_SEGMENT_THRESHOLD) {
      asset = await this.assembleToTempFile(cacheKey, orderedUrls, opts, signal);
    } else {
      asset = await this.assembleInMemoryOrSpill(cacheKey, orderedUrls, opts, signal);
    }

    if (this.disposed) {
      this.removeAssetFile(asset);
      throw new Error('HlsAssembler disposed during assembly');
    }

    this.storeAndEvict(cacheKey, asset);
    return asset;
  }

  private async assembleInMemoryOrSpill(
    cacheKey: string,
    orderedUrls: string[],
    opts: HlsAssembleRequestOptions,
    signal: AbortSignal,
  ): Promise<HlsAssembledAsset> {
    const buffers = new Array<Buffer>(orderedUrls.length);
    let nextIdx = 0;
    let totalBytes = 0;
    const workers = Math.min(this.concurrency, orderedUrls.length);

    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (nextIdx < orderedUrls.length) {
          if (signal.aborted) {
            throw signal.reason ?? new Error('Aborted');
          }
          const idx = nextIdx++;
          const buf = await this.fetchSegmentWithRetry(orderedUrls[idx], opts.userAgent, signal);
          buffers[idx] = buf;
          totalBytes += buf.byteLength;
        }
      }),
    );

    const now = Date.now();
    if (totalBytes > this.maxMemoryBytes) {
      const filePath = this.createTempFilePath(cacheKey);
      const fd = await fs.promises.open(filePath, 'w');
      try {
        for (const buf of buffers) {
          await fd.write(buf);
        }
      } catch (err) {
        await fd.close().catch(() => undefined);
        fs.rmSync(filePath, { force: true });
        throw err;
      }
      await fd.close();
      return {
        storage: 'file',
        filePath,
        totalBytes,
        contentType: opts.contentType,
        createdAt: now,
        lastAccessAt: now,
      };
    }

    const combined = Buffer.concat(buffers, totalBytes);
    return {
      storage: 'memory',
      buffer: combined,
      totalBytes: combined.byteLength,
      contentType: opts.contentType,
      createdAt: now,
      lastAccessAt: now,
    };
  }

  private async assembleToTempFile(
    cacheKey: string,
    orderedUrls: string[],
    opts: HlsAssembleRequestOptions,
    signal: AbortSignal,
  ): Promise<HlsAssembledAsset> {
    const filePath = this.createTempFilePath(cacheKey);
    const fd = await fs.promises.open(filePath, 'w');
    let totalBytes = 0;

    try {
      for (let start = 0; start < orderedUrls.length; start += FILE_BATCH_SIZE) {
        if (signal.aborted) {
          throw signal.reason ?? new Error('Aborted');
        }
        const batchUrls = orderedUrls.slice(start, start + FILE_BATCH_SIZE);
        const batchBufs = await Promise.all(
          batchUrls.map((u) => this.fetchSegmentWithRetry(u, opts.userAgent, signal)),
        );
        for (const buf of batchBufs) {
          await fd.write(buf);
          totalBytes += buf.byteLength;
        }
      }
    } catch (err) {
      await fd.close().catch(() => undefined);
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }

    await fd.close();
    const now = Date.now();
    return {
      storage: 'file',
      filePath,
      totalBytes,
      contentType: opts.contentType,
      createdAt: now,
      lastAccessAt: now,
    };
  }

  private createTempFilePath(cacheKey: string): string {
    fs.mkdirSync(this.tempDir, { recursive: true });
    const hash = crypto.createHash('sha1').update(cacheKey).digest('hex').slice(0, 16);
    return path.join(this.tempDir, `${hash}-${Date.now()}.m4a`);
  }

  private removeAssetFile(asset: HlsAssembledAsset): void {
    if (asset.storage !== 'file') return;
    try {
      if (fs.existsSync(asset.filePath)) {
        fs.rmSync(asset.filePath, { force: true });
      }
    } catch (err) {
      log.debug('Failed removing evicted HLS temp file:', err);
    }
  }

  private storeAndEvict(cacheKey: string, asset: HlsAssembledAsset): void {
    const prev = this.cache.get(cacheKey);
    if (prev && prev !== asset) {
      this.removeAssetFile(prev);
    }
    this.cache.set(cacheKey, asset);

    // Evict expired entries first
    const now = Date.now();
    for (const [key, item] of this.cache.entries()) {
      if (key !== cacheKey && now - item.createdAt > this.ttlMs) {
        this.cache.delete(key);
        this.removeAssetFile(item);
      }
    }

    // Enforce memory entry count & total byte cap
    const memEntries = Array.from(this.cache.entries())
      .filter(([, v]) => v.storage === 'memory')
      .sort((a, b) => a[1].lastAccessAt - b[1].lastAccessAt);
    let memBytes = memEntries.reduce((sum, [, v]) => sum + v.totalBytes, 0);
    while (
      memEntries.length > 1 &&
      (memEntries.length > this.maxMemoryEntries || memBytes > this.maxMemoryBytes)
    ) {
      const oldest = memEntries.shift()!;
      if (oldest[0] === cacheKey) continue;
      this.cache.delete(oldest[0]);
      memBytes -= oldest[1].totalBytes;
    }

    // Enforce file entry count cap
    const fileEntries = Array.from(this.cache.entries())
      .filter(([, v]) => v.storage === 'file')
      .sort((a, b) => a[1].lastAccessAt - b[1].lastAccessAt);
    while (fileEntries.length > this.maxFileEntries) {
      const oldest = fileEntries.shift()!;
      if (oldest[0] === cacheKey) continue;
      this.cache.delete(oldest[0]);
      this.removeAssetFile(oldest[1]);
    }
  }
}
