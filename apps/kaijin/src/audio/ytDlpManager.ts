import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  toCanonicalTrackId,
  type SearchSource,
  type Track,
  type YtDlpCheckUpdateResponse,
  type YtDlpSource,
  type YtDlpUpdateResponse,
} from '@kaijin-re-zero/shared';
import { createLogger } from '../utils/logger.js';
import {
  computeSafeStreamExpiry,
  type PreferAudioFormat,
  type ResolvedAudioStream,
} from './types.js';

const log = createLogger('audio:yt-dlp');

const GITHUB_LATEST_RELEASE_URL = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_EXTRACT_TIMEOUT_MS = 18_000;
const DEFAULT_SEARCH_TIMEOUT_MS = 12_000;
const DEFAULT_VERSION_TIMEOUT_MS = 6_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface ResolvedYtDlpBinary {
  path: string | null;
  source: YtDlpSource;
}

export interface YtDlpManagerOptions {
  userDataDir?: string;
  resourcesDir?: string;
  repoRoot?: string;
  envPathOverride?: string;
  jsRuntimePath?: string;
  fetchImpl?: typeof fetch;
  /** Optional override for tests to avoid spawning real yt-dlp binaries. */
  customExecutor?: (
    binaryPath: string,
    args: string[],
    opts: { timeoutMs: number; signal?: AbortSignal; env: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string; stderr: string }>;
}

interface YtDlpDumpJson {
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  artist?: string;
  creator?: string;
  webpage_url?: string;
  original_url?: string;
  url?: string;
  duration?: number;
  thumbnail?: string;
  ext?: string;
  acodec?: string;
  abr?: number;
  tbr?: number;
  asr?: number;
  filesize?: number;
  filesize_approx?: number;
  format_id?: string;
  protocol?: string;
  http_headers?: Record<string, string>;
  extractor_key?: string;
  extractor?: string;
  is_live?: boolean;
}

interface GithubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  digest?: string | null;
}

interface GithubLatestRelease {
  tag_name?: string;
  html_url?: string;
  assets?: GithubReleaseAsset[];
}

function inferContentTypeFromExtOrUrl(ext?: string, acodec?: string, url?: string): string {
  const lowerExt = (ext ?? '').toLowerCase();
  const lowerCodec = (acodec ?? '').toLowerCase();
  if (lowerExt === 'webm' || lowerCodec.includes('opus')) return 'audio/webm';
  if (lowerExt === 'm4a' || lowerExt === 'mp4' || lowerCodec.includes('mp4a') || lowerCodec.includes('aac')) {
    return 'audio/mp4';
  }
  if (lowerExt === 'mp3' || lowerCodec.includes('mp3')) return 'audio/mpeg';
  if (lowerExt === 'ogg' || lowerExt === 'opus') return 'audio/ogg';
  if (lowerExt === 'flac') return 'audio/flac';
  if (lowerExt === 'wav') return 'audio/wav';
  if (url) {
    try {
      const parsed = new URL(url);
      const mime = parsed.searchParams.get('mime');
      if (mime && mime.startsWith('audio/')) return mime;
      if (parsed.pathname.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
      if (parsed.pathname.endsWith('.mp3')) return 'audio/mpeg';
      if (parsed.pathname.endsWith('.m4a')) return 'audio/mp4';
    } catch {
      // Ignore malformed URL
    }
  }
  return 'audio/webm';
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already dead
    }
    return;
  }

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref();
    } catch {
      // Fallback below
    }
  }

  try {
    child.kill('SIGKILL');
  } catch {
    // Already dead
  }
}

function findInSystemPath(binaryNames: readonly string[]): string | null {
  const envPath = process.env.PATH ?? process.env.Path ?? '';
  if (!envPath) return null;
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of binaryNames) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Skip inaccessible directory
      }
    }
  }
  return null;
}

function parseSha256Sums(content: string, filename: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (match?.[1] && match[2].trim().toLowerCase() === filename.toLowerCase()) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

function normalizeVersionTag(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^v/i, '');
  return trimmed.length > 0 ? trimmed : null;
}

function isYoutubeUrl(target: string): boolean {
  return /(?:youtube\.com|youtu\.be|music\.youtube\.com)/i.test(target) || /^[A-Za-z0-9_-]{11}$/.test(target);
}

/**
 * Resilient, portable-safe manager for bundled / self-updated `yt-dlp.exe`.
 *
 * Binary resolution priority:
 *  1. `<userDataDir>/bin/yt-dlp.exe` (self-updated override, portable-safe)
 *  2. `<resourcesDir>/bin/yt-dlp.exe` or `<repoRoot>/infra/bin/yt-dlp.exe` (bundled)
 *  3. `YTDLP_PATH` env var or system `PATH`
 */
export class YtDlpManager {
  private readonly activeProcesses = new Set<ChildProcess>();
  private readonly fetchImpl: typeof fetch;
  private readonly jsRuntimePath: string;
  private cachedBinary: ResolvedYtDlpBinary | null = null;
  private cachedVersion: { binaryPath: string; version: string } | null = null;
  private cachedJsRuntimesSupport: { binaryPath: string; supported: boolean } | null = null;

  constructor(private readonly options: YtDlpManagerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.jsRuntimePath = options.jsRuntimePath ?? process.execPath;
    this.loadMetaDiskCache();
  }

  private getMetaCachePath(): string | null {
    if (!this.options.userDataDir) return null;
    return path.join(this.options.userDataDir, 'cache', 'yt-dlp-meta.json');
  }

  private loadMetaDiskCache(): void {
    const metaPath = this.getMetaCachePath();
    if (!metaPath || !fs.existsSync(metaPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        binaryPath?: string;
        size?: number;
        mtimeMs?: number;
        version?: string;
        supportsJsRuntimes?: boolean;
      };
      if (!parsed.binaryPath || !fs.existsSync(parsed.binaryPath)) return;
      const st = fs.statSync(parsed.binaryPath);
      if (st.size !== parsed.size || Math.abs(st.mtimeMs - (parsed.mtimeMs ?? 0)) > 10) {
        return;
      }
      if (typeof parsed.version === 'string' && parsed.version.length > 0) {
        this.cachedVersion = { binaryPath: parsed.binaryPath, version: parsed.version };
      }
      if (typeof parsed.supportsJsRuntimes === 'boolean') {
        this.cachedJsRuntimesSupport = {
          binaryPath: parsed.binaryPath,
          supported: parsed.supportsJsRuntimes,
        };
      }
    } catch {
      // Ignore corrupt cache file
    }
  }

  private saveMetaDiskCache(binaryPath: string): void {
    const metaPath = this.getMetaCachePath();
    if (!metaPath || !fs.existsSync(binaryPath)) return;
    try {
      const st = fs.statSync(binaryPath);
      fs.mkdirSync(path.dirname(metaPath), { recursive: true });
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          binaryPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
          version:
            this.cachedVersion?.binaryPath === binaryPath ? this.cachedVersion.version : null,
          supportsJsRuntimes:
            this.cachedJsRuntimesSupport?.binaryPath === binaryPath
              ? this.cachedJsRuntimesSupport.supported
              : null,
        }) + '\n',
        'utf8',
      );
    } catch {
      // Non-fatal
    }
  }

  getUserBinDir(): string | null {
    if (!this.options.userDataDir) return null;
    return path.join(this.options.userDataDir, 'bin');
  }

  resolveBinary(forceRefresh = false): ResolvedYtDlpBinary {
    if (!forceRefresh && this.cachedBinary) {
      if (this.cachedBinary.path && fs.existsSync(this.cachedBinary.path)) {
        return this.cachedBinary;
      }
    }

    const exeName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';

    // 1. User-updated override in <userDataDir>/bin/yt-dlp.exe
    if (this.options.userDataDir) {
      const userCandidate = path.join(this.options.userDataDir, 'bin', exeName);
      if (fs.existsSync(userCandidate)) {
        this.cachedBinary = { path: userCandidate, source: 'user' };
        return this.cachedBinary;
      }
    }

    // 2. Bundled binary in <resourcesDir>/bin/yt-dlp.exe or <repoRoot>/infra/bin/yt-dlp.exe
    const bundledCandidates: string[] = [];
    if (this.options.resourcesDir) {
      bundledCandidates.push(path.join(this.options.resourcesDir, 'bin', exeName));
      bundledCandidates.push(path.join(this.options.resourcesDir, 'infra', 'bin', exeName));
    }
    if (this.options.repoRoot) {
      bundledCandidates.push(path.join(this.options.repoRoot, 'infra', 'bin', exeName));
    }
    for (const candidate of bundledCandidates) {
      if (fs.existsSync(candidate)) {
        this.cachedBinary = { path: candidate, source: 'bundled' };
        return this.cachedBinary;
      }
    }

    // 3. YTDLP_PATH override or system PATH
    const envOverride = (this.options.envPathOverride ?? process.env.YTDLP_PATH ?? '').trim();
    if (envOverride && fs.existsSync(envOverride)) {
      this.cachedBinary = { path: path.resolve(envOverride), source: 'path' };
      return this.cachedBinary;
    }

    const fromPath = findInSystemPath(
      process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp.cmd', 'yt-dlp'] : ['yt-dlp'],
    );
    if (fromPath) {
      this.cachedBinary = { path: fromPath, source: 'path' };
      return this.cachedBinary;
    }

    this.cachedBinary = { path: null, source: 'missing' };
    return this.cachedBinary;
  }

  refreshBinary(): ResolvedYtDlpBinary {
    this.cachedBinary = null;
    this.cachedVersion = null;
    this.cachedJsRuntimesSupport = null;
    return this.resolveBinary(true);
  }

  isAvailable(): boolean {
    return this.resolveBinary().path !== null;
  }

  getActiveProcessCount(): number {
    return this.activeProcesses.size;
  }

  getCachedVersion(): string | null {
    const resolved = this.resolveBinary();
    if (!resolved.path) return null;
    if (this.cachedVersion && this.cachedVersion.binaryPath === resolved.path) {
      return this.cachedVersion.version;
    }
    return null;
  }

  private buildChildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Allow Electron executable to run as standard Node when invoked by yt-dlp `--js-runtimes`
    env.ELECTRON_RUN_AS_NODE = '1';
    return env;
  }

  private async runBinary(
    binaryPath: string,
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; stderr: string }> {
    if (signal?.aborted) {
      const err = new Error('yt-dlp invocation aborted before start');
      err.name = 'AbortError';
      throw err;
    }

    const env = this.buildChildEnv();
    if (this.options.customExecutor) {
      return this.options.customExecutor(binaryPath, args, { timeoutMs, signal, env });
    }

    return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(binaryPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });

      this.activeProcesses.add(child);
      let settled = false;
      let stdoutLen = 0;
      let stderrLen = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      const cleanup = () => {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        this.activeProcesses.delete(child);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        killProcessTree(child);
        reject(err);
      };

      const onAbort = () => {
        const err = new Error('yt-dlp invocation aborted');
        err.name = 'AbortError';
        fail(err);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        const err = new Error(`yt-dlp timed out after ${timeoutMs}ms`);
        err.name = 'TimeoutError';
        fail(err);
      }, timeoutMs);
      timer.unref();

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutLen + chunk.byteLength <= MAX_OUTPUT_BYTES) {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.byteLength;
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrLen + chunk.byteLength <= MAX_OUTPUT_BYTES) {
          stderrChunks.push(chunk);
          stderrLen += chunk.byteLength;
        }
      });

      child.once('error', (err) => {
        fail(err);
      });

      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        const stdout = Buffer.concat(stdoutChunks, stdoutLen).toString('utf8');
        const stderr = Buffer.concat(stderrChunks, stderrLen).toString('utf8');
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          const detail = stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
          reject(new Error(`yt-dlp exited with code ${code ?? 'unknown'}${detail ? `: ${detail}` : ''}`));
        }
      });
    });
  }

  async getVersion(signal?: AbortSignal): Promise<string | null> {
    const resolved = this.resolveBinary();
    if (!resolved.path) return null;

    if (this.cachedVersion && this.cachedVersion.binaryPath === resolved.path) {
      return this.cachedVersion.version;
    }

    try {
      const { stdout } = await this.runBinary(
        resolved.path,
        ['--version'],
        DEFAULT_VERSION_TIMEOUT_MS,
        signal,
      );
      const version = normalizeVersionTag(stdout.split(/\r?\n/)[0]);
      if (version) {
        this.cachedVersion = { binaryPath: resolved.path, version };
        this.saveMetaDiskCache(resolved.path);
      }
      return version;
    } catch (err) {
      log.debug('Failed to query yt-dlp version:', err);
      return null;
    }
  }

  async supportsJsRuntimes(signal?: AbortSignal): Promise<boolean> {
    const resolved = this.resolveBinary();
    if (!resolved.path) return false;

    if (this.cachedJsRuntimesSupport && this.cachedJsRuntimesSupport.binaryPath === resolved.path) {
      return this.cachedJsRuntimesSupport.supported;
    }

    try {
      const { stdout } = await this.runBinary(
        resolved.path,
        ['--help'],
        DEFAULT_VERSION_TIMEOUT_MS,
        signal,
      );
      const supported = stdout.includes('--js-runtimes');
      this.cachedJsRuntimesSupport = { binaryPath: resolved.path, supported };
      this.saveMetaDiskCache(resolved.path);
      return supported;
    } catch {
      this.cachedJsRuntimesSupport = { binaryPath: resolved.path, supported: false };
      return false;
    }
  }

  /**
   * Extracts the best playable audio stream metadata and direct URL via `yt-dlp --dump-json`.
   */
  async extractAudioStream(
    targetUrl: string,
    opts: {
      preferFormat?: PreferAudioFormat;
      timeoutMs?: number;
      signal?: AbortSignal;
      useJsRuntime?: boolean;
    } = {},
  ): Promise<ResolvedAudioStream> {
    const resolved = this.resolveBinary();
    if (!resolved.path) {
      throw new Error('yt-dlp executable not found');
    }

    const prefer = opts.preferFormat ?? 'opus';
    const formatSelector =
      prefer === 'aac'
        ? 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=webm]/bestaudio'
        : 'bestaudio[acodec=opus][ext=webm]/bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio';

    const baseArgs: string[] = [
      '--no-playlist',
      '--no-warnings',
      '--no-check-certificates',
      '--force-ipv4',
      '-f',
      formatSelector,
      '--dump-json',
    ];

    const isYt = isYoutubeUrl(targetUrl);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;

    // Pass 1: Fast default yt-dlp clients (avoids ~1.5s JS challenge runtime startup when direct clients succeed)
    let stdout: string;
    try {
      const res = await this.runBinary(
        resolved.path,
        [...baseArgs, targetUrl],
        timeoutMs,
        opts.signal,
      );
      stdout = res.stdout;
    } catch (firstErr) {
      if ((firstErr as { name?: string })?.name === 'AbortError' || opts.signal?.aborted) {
        throw firstErr;
      }
      const canRetryWithJsRuntime =
        isYt &&
        opts.useJsRuntime !== false &&
        Boolean(this.jsRuntimePath) &&
        (await this.supportsJsRuntimes(opts.signal));
      if (!canRetryWithJsRuntime) {
        throw firstErr;
      }
      // Pass 2: Retry with --js-runtimes node:<electronExecPath> for JS-signature-gated tracks
      const retryRes = await this.runBinary(
        resolved.path,
        [...baseArgs, '--js-runtimes', `node:${this.jsRuntimePath}`, targetUrl],
        timeoutMs,
        opts.signal,
      );
      stdout = retryRes.stdout;
    }

    const jsonLine = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('{') && l.endsWith('}'));

    if (!jsonLine) {
      throw new Error('yt-dlp returned no JSON metadata');
    }

    const info = JSON.parse(jsonLine) as YtDlpDumpJson;
    if (!info.url || !/^https?:\/\//i.test(info.url)) {
      throw new Error('yt-dlp returned no direct audio stream URL');
    }

    const contentType = inferContentTypeFromExtOrUrl(info.ext, info.acodec, info.url);
    const isOpus = contentType.includes('webm') || (info.acodec ?? '').toLowerCase().includes('opus');
    const isAac =
      contentType.includes('mp4') ||
      (info.acodec ?? '').toLowerCase().includes('mp4a') ||
      (info.acodec ?? '').toLowerCase().includes('aac');
    const isMp3 = contentType.includes('mpeg') || (info.ext ?? '').toLowerCase() === 'mp3';
    const isHls =
      (info.protocol ?? '').toLowerCase().includes('m3u8') ||
      info.url.toLowerCase().includes('.m3u8');

    const userAgent =
      info.http_headers?.['User-Agent'] ??
      info.http_headers?.['user-agent'] ??
      DEFAULT_UA;

    const rawLength = info.filesize ?? info.filesize_approx;
    const contentLength =
      typeof rawLength === 'number' && Number.isSafeInteger(rawLength) && rawLength > 0
        ? rawLength
        : undefined;

    const rawBitrate = info.abr ?? info.tbr;
    const bitrateKbps =
      typeof rawBitrate === 'number' && Number.isFinite(rawBitrate) && rawBitrate > 0
        ? Math.round(rawBitrate)
        : isOpus
          ? 160
          : isAac
            ? 128
            : undefined;

    const sampleRate =
      typeof info.asr === 'number' && Number.isFinite(info.asr) && info.asr > 0
        ? Math.round(info.asr)
        : isOpus
          ? 48000
          : 44100;

    const codec = isOpus
      ? 'Opus 48kHz'
      : isAac
        ? 'AAC'
        : isMp3
          ? 'MP3'
          : info.acodec || contentType;

    const parsedItag = info.format_id && /^\d+$/.test(info.format_id)
      ? Number.parseInt(info.format_id, 10)
      : undefined;

    const { expiresAt, upstreamExpiresAt } = computeSafeStreamExpiry(info.url);

    return {
      url: info.url,
      userAgent,
      ...(info.http_headers ? { headers: info.http_headers } : {}),
      contentType,
      ...(contentLength !== undefined ? { contentLength } : {}),
      ...(parsedItag !== undefined ? { itag: parsedItag } : {}),
      codec,
      ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
      sampleRate,
      loudnessDb: null,
      clientName: 'YT_DLP',
      sourceProvider: 'yt-dlp',
      isHls,
      expiresAt,
      ...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
    };
  }

  /**
   * Searches via `yt-dlp` (`scsearch<N>:<query>` or `ytsearch<N>:<query>`) as a resilient fallback.
   */
  async searchTracks(
    query: string,
    source: 'soundcloud' | 'youtube',
    limit = 10,
    signal?: AbortSignal,
  ): Promise<Track[]> {
    const resolved = this.resolveBinary();
    if (!resolved.path) return [];

    const clamped = Math.max(1, Math.min(25, limit));
    const prefix = source === 'soundcloud' ? 'scsearch' : 'ytsearch';
    const searchExpr = `${prefix}${clamped}:${query}`;

    const { stdout } = await this.runBinary(
      resolved.path,
      [
        '--flat-playlist',
        '--no-warnings',
        '--no-check-certificates',
        '--dump-json',
        searchExpr,
      ],
      DEFAULT_SEARCH_TIMEOUT_MS,
      signal,
    );

    const tracks: Track[] = [];
    const seen = new Set<string>();

    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('{')) continue;
      try {
        const item = JSON.parse(line) as YtDlpDumpJson;
        const rawId = item.id?.trim();
        const title = item.title?.trim();
        if (!rawId || !title) continue;
        const canonicalId = toCanonicalTrackId(source, rawId);
        if (seen.has(canonicalId)) continue;
        seen.add(canonicalId);

        const author = (item.artist || item.uploader || item.channel || item.creator || 'Unknown Artist').trim();
        const durationMs =
          typeof item.duration === 'number' && Number.isFinite(item.duration) && item.duration > 0
            ? Math.round(item.duration * 1000)
            : 0;
        const uri =
          item.webpage_url ||
          item.original_url ||
          (source === 'youtube'
            ? `https://www.youtube.com/watch?v=${rawId}`
            : item.url || null);
        const isStream = Boolean(item.is_live);

        tracks.push({
          encoded: '',
          identifier: canonicalId,
          title,
          author,
          durationMs,
          isStream,
          isSeekable: !isStream,
          uri,
          artworkUrl: item.thumbnail ?? null,
          source: source as SearchSource,
          isrc: null,
          album: null,
          artistBrowseId: null,
          localPath: null,
          requester: null,
        });

        if (tracks.length >= clamped) break;
      } catch {
        // Skip unparseable line
      }
    }

    return tracks;
  }

  /**
   * Checks GitHub releases for the latest `yt-dlp` version without modifying disk.
   */
  async checkForUpdate(signal?: AbortSignal): Promise<YtDlpCheckUpdateResponse> {
    const resolved = this.resolveBinary();
    const currentVersion = await this.getVersion(signal);

    try {
      const combinedSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000);
      const res = await this.fetchImpl(GITHUB_LATEST_RELEASE_URL, {
        headers: {
          'User-Agent': 'Spotibai-Desktop',
          Accept: 'application/vnd.github+json',
        },
        signal: combinedSignal,
      });

      if (!res.ok) {
        return {
          currentVersion,
          latestVersion: null,
          updateAvailable: false,
          releaseUrl: null,
          source: resolved.source,
          error: `GitHub release check returned HTTP ${res.status}`,
        };
      }

      const release = (await res.json()) as GithubLatestRelease;
      const latestVersion = normalizeVersionTag(release.tag_name);
      const updateAvailable =
        Boolean(latestVersion) && (!currentVersion || latestVersion !== currentVersion);

      return {
        currentVersion,
        latestVersion,
        updateAvailable,
        releaseUrl: release.html_url ?? null,
        source: resolved.source,
        error: null,
      };
    } catch (err) {
      return {
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: null,
        source: resolved.source,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Downloads the latest `yt-dlp.exe` from GitHub releases, verifies its SHA-256 against
   * the release asset `digest` or `SHA2-256SUMS`, validates `--version`, and atomically
   * replaces `<userDataBinDir>/yt-dlp.exe`.
   */
  async selfUpdate(
    userDataBinDir?: string,
    signal?: AbortSignal,
  ): Promise<YtDlpUpdateResponse> {
    const targetDir = userDataBinDir ?? this.getUserBinDir();
    const resolvedBefore = this.resolveBinary();
    const previousVersion = await this.getVersion(signal);

    if (!targetDir) {
      throw new Error('Cannot self-update yt-dlp: no writable userData bin directory configured');
    }

    const assetName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    const releaseSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000);

    const releaseRes = await this.fetchImpl(GITHUB_LATEST_RELEASE_URL, {
      headers: {
        'User-Agent': 'Spotibai-Desktop',
        Accept: 'application/vnd.github+json',
      },
      signal: releaseSignal,
    });

    if (!releaseRes.ok) {
      throw new Error(`Failed to fetch yt-dlp latest release metadata (HTTP ${releaseRes.status})`);
    }

    const release = (await releaseRes.json()) as GithubLatestRelease;
    const latestVersion = normalizeVersionTag(release.tag_name);
    const assets = release.assets ?? [];
    const binaryAsset = assets.find((a) => a.name === assetName && a.browser_download_url);

    if (!binaryAsset?.browser_download_url) {
      throw new Error(`Latest yt-dlp release is missing asset ${assetName}`);
    }

    if (previousVersion && latestVersion && previousVersion === latestVersion && resolvedBefore.source === 'user') {
      return {
        updated: false,
        previousVersion,
        version: previousVersion,
        path: resolvedBefore.path,
        source: resolvedBefore.source,
        message: `yt-dlp is already up to date (${previousVersion})`,
      };
    }

    // Obtain expected SHA-256 from GitHub release `digest` or `SHA2-256SUMS` asset
    let expectedSha256: string | null = null;
    if (typeof binaryAsset.digest === 'string') {
      const m = /^sha256:([a-fA-F0-9]{64})$/i.exec(binaryAsset.digest.trim());
      if (m?.[1]) {
        expectedSha256 = m[1].toLowerCase();
      }
    }

    if (!expectedSha256) {
      const sumsAsset = assets.find((a) => a.name === 'SHA2-256SUMS' && a.browser_download_url);
      if (sumsAsset?.browser_download_url) {
        const sumsRes = await this.fetchImpl(sumsAsset.browser_download_url, {
          headers: { 'User-Agent': 'Spotibai-Desktop' },
          signal: releaseSignal,
        });
        if (sumsRes.ok) {
          const sumsText = await sumsRes.text();
          expectedSha256 = parseSha256Sums(sumsText, assetName);
        }
      }
    }

    if (!expectedSha256) {
      throw new Error(`Could not obtain SHA-256 checksum for ${assetName} — aborting update for safety`);
    }

    // Download binary
    const dlSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
      : AbortSignal.timeout(120_000);
    const dlRes = await this.fetchImpl(binaryAsset.browser_download_url, {
      headers: { 'User-Agent': 'Spotibai-Desktop' },
      signal: dlSignal,
    });
    if (!dlRes.ok) {
      throw new Error(`Failed to download ${assetName} (HTTP ${dlRes.status})`);
    }

    const buf = Buffer.from(await dlRes.arrayBuffer());
    const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `SHA-256 mismatch for ${assetName}: expected ${expectedSha256}, got ${actualSha256}`,
      );
    }

    fs.mkdirSync(targetDir, { recursive: true });
    const finalPath = path.join(targetDir, assetName);
    const tempPath = path.join(targetDir, `${assetName}.part.${crypto.randomBytes(6).toString('hex')}`);

    try {
      await fs.promises.writeFile(tempPath, buf, { mode: 0o755 });

      // Validate the downloaded binary executes cleanly before atomic swap (when not using mocked tiny binary)
      let verifiedVersion = latestVersion;
      if (!this.options.customExecutor) {
        const check = await this.runBinary(tempPath, ['--version'], DEFAULT_VERSION_TIMEOUT_MS, signal);
        const parsedVer = normalizeVersionTag(check.stdout.split(/\r?\n/)[0]);
        if (!parsedVer) {
          throw new Error('Downloaded yt-dlp binary failed --version validation');
        }
        verifiedVersion = parsedVer;
      }

      // Kill active yt-dlp children briefly if replacing an existing user binary on Windows
      if (resolvedBefore.source === 'user' && this.activeProcesses.size > 0) {
        this.killAllActive();
      }

      // Atomic replace (Windows-safe: rename over existing or via .old backup)
      try {
        await fs.promises.rename(tempPath, finalPath);
      } catch {
        const backupPath = `${finalPath}.old`;
        await fs.promises.unlink(backupPath).catch(() => undefined);
        if (fs.existsSync(finalPath)) {
          await fs.promises.rename(finalPath, backupPath);
        }
        try {
          await fs.promises.rename(tempPath, finalPath);
          await fs.promises.unlink(backupPath).catch(() => undefined);
        } catch (swapErr) {
          if (fs.existsSync(backupPath) && !fs.existsSync(finalPath)) {
            await fs.promises.rename(backupPath, finalPath).catch(() => undefined);
          }
          throw swapErr;
        }
      }

      this.refreshBinary();
      if (verifiedVersion) {
        this.cachedVersion = { binaryPath: finalPath, version: verifiedVersion };
        this.saveMetaDiskCache(finalPath);
      }

      log.info(`Updated yt-dlp to ${verifiedVersion ?? 'latest'} at ${finalPath}`);

      return {
        updated: true,
        previousVersion,
        version: verifiedVersion,
        path: finalPath,
        source: 'user',
        message: `Updated yt-dlp to ${verifiedVersion ?? 'latest'}`,
      };
    } catch (err) {
      await fs.promises.unlink(tempPath).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Immediately terminates all active `yt-dlp` child process trees (zero zombie processes).
   */
  killAllActive(): number {
    const count = this.activeProcesses.size;
    for (const child of Array.from(this.activeProcesses)) {
      killProcessTree(child);
      this.activeProcesses.delete(child);
    }
    if (count > 0) {
      log.info(`Terminated ${count} active yt-dlp process(es)`);
    }
    return count;
  }
}
