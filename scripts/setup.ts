import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// Inline defaults so `npm run setup` works on a fresh clone before `packages/shared` is built
const DEFAULT_BRIDGE_HOST = '127.0.0.1';
const DEFAULT_BRIDGE_PORT = 4789;
const DEFAULT_VOLUME = 80;

export const YTDLP_VERSION = '2026.12.12';
export const YTDLP_URL =
  'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp.exe';
export const YTDLP_SHA256 =
  '4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(REPO_ROOT, '.env');

export const YTDLP_DIR = path.join(REPO_ROOT, 'infra', 'bin');
export const YTDLP_PATH = path.join(YTDLP_DIR, 'yt-dlp.exe');

function loadExistingEnv(): Record<string, string> {
  if (!fs.existsSync(ENV_PATH)) return {};
  return dotenv.parse(fs.readFileSync(ENV_PATH, 'utf8'));
}

function formatEnvValue(value: string): string {
  if (value === '') return '';
  if (/[\s#"']/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function ensureDirectories(musicDir: string): void {
  const resolvedMusic = path.isAbsolute(musicDir)
    ? musicDir
    : path.resolve(REPO_ROOT, musicDir);
  const dataDir = path.join(REPO_ROOT, 'data');

  fs.mkdirSync(resolvedMusic, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(YTDLP_DIR, { recursive: true });
}

export function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead > 0) {
        hash.update(buf.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').toLowerCase();
}

export function runYtDlpVersion(binaryPath: string = YTDLP_PATH): string {
  const res = spawnSync(binaryPath, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });

  if (res.error) {
    throw new Error(`Failed to execute ${binaryPath} --version: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderr = (res.stderr || '').trim();
    throw new Error(
      `${binaryPath} --version exited with code ${res.status ?? 1}${stderr ? `: ${stderr}` : ''}`,
    );
  }
  const version = (res.stdout || '').trim();
  if (!version) {
    throw new Error(`${binaryPath} --version returned empty output`);
  }
  return version;
}

export function verifyYtDlpBinary(binaryPath: string = YTDLP_PATH): {
  sha256: string;
  version: string;
} {
  if (!fs.existsSync(binaryPath)) {
    throw new Error(
      `Missing pinned yt-dlp binary at ${binaryPath}. Run \`npm run setup\` first.`,
    );
  }

  const actualSha256 = computeFileSha256(binaryPath);
  if (actualSha256 !== YTDLP_SHA256.toLowerCase()) {
    throw new Error(
      `SHA-256 checksum mismatch for ${binaryPath}!\n` +
        `  Expected: ${YTDLP_SHA256}\n` +
        `  Actual:   ${actualSha256}\n` +
        `Delete the file and re-run \`npm run setup\`.`,
    );
  }

  const version = runYtDlpVersion(binaryPath);
  return { sha256: actualSha256, version };
}

async function downloadYtDlp(): Promise<{ sha256: string; version: string }> {
  fs.mkdirSync(YTDLP_DIR, { recursive: true });
  const tmpPath = `${YTDLP_PATH}.tmp.${process.pid}`;

  console.log(`[setup] Downloading pinned yt-dlp ${YTDLP_VERSION} from ${YTDLP_URL}...`);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);

  try {
    const response = await fetch(YTDLP_URL, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Spotibai-Setup/1.0',
      },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to download yt-dlp ${YTDLP_VERSION}: HTTP ${response.status} ${response.statusText}`,
      );
    }

    const arrayBuffer = await response.arrayBuffer();
    const bytes = Buffer.from(arrayBuffer);
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex').toLowerCase();

    if (actualSha256 !== YTDLP_SHA256.toLowerCase()) {
      throw new Error(
        `Downloaded yt-dlp.exe SHA-256 checksum mismatch!\n` +
          `  Expected: ${YTDLP_SHA256}\n` +
          `  Actual:   ${actualSha256}`,
      );
    }

    fs.writeFileSync(tmpPath, bytes);
    fs.renameSync(tmpPath, YTDLP_PATH);

    const version = runYtDlpVersion(YTDLP_PATH);
    return { sha256: actualSha256, version };
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore temp cleanup failure
      }
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

export async function ensureYtDlpBinary(): Promise<{
  sha256: string;
  version: string;
  cached: boolean;
}> {
  if (fs.existsSync(YTDLP_PATH)) {
    const verified = verifyYtDlpBinary(YTDLP_PATH);
    return { ...verified, cached: true };
  }

  const downloaded = await downloadYtDlp();
  return { ...downloaded, cached: false };
}

function runCheckMode(): void {
  const existing = loadExistingEnv();
  const hasEnv = fs.existsSync(ENV_PATH);
  const musicDir = existing.MUSIC_DIR || path.join(os.homedir(), 'Music');
  const resolvedMusic = path.isAbsolute(musicDir)
    ? musicDir
    : path.resolve(REPO_ROOT, musicDir);
  const dataDir = path.join(REPO_ROOT, 'data');

  let ytDlpOk = false;
  let ytDlpSummary = 'missing (run `npm run setup`)';
  if (fs.existsSync(YTDLP_PATH)) {
    try {
      const verified = verifyYtDlpBinary(YTDLP_PATH);
      ytDlpOk = true;
      ytDlpSummary = `${YTDLP_PATH} (v${verified.version}, SHA-256 verified)`;
    } catch (err) {
      ytDlpOk = false;
      ytDlpSummary = `INVALID — ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  console.log('\n=== Spotibai Environment Check ===');
  console.log(`Node.js:          ${process.version}`);
  console.log(`.env present:     ${hasEnv ? 'yes' : 'no (run `npm run setup`)'}`);
  console.log(`yt-dlp binary:    ${ytDlpSummary}`);
  console.log(
    `Music directory:  ${resolvedMusic} (${fs.existsSync(resolvedMusic) ? 'ok' : 'missing'})`,
  );
  console.log(`Data directory:   ${dataDir} (${fs.existsSync(dataDir) ? 'ok' : 'missing'})`);

  if (!hasEnv || !ytDlpOk) {
    process.exitCode = 1;
  }
  console.log('');
}

async function main(): Promise<void> {
  if (process.argv.includes('--check')) {
    runCheckMode();
    return;
  }

  console.log('\n==================================================');
  console.log('  Spotibai — One-Command Setup');
  console.log('==================================================\n');

  const existing = loadExistingEnv();
  const bridgeToken = existing.BRIDGE_TOKEN?.trim() || crypto.randomBytes(32).toString('hex');
  const bridgeHost = existing.BRIDGE_HOST || DEFAULT_BRIDGE_HOST;
  const bridgePort = existing.BRIDGE_PORT || String(DEFAULT_BRIDGE_PORT);
  const musicDir = existing.MUSIC_DIR || path.join(os.homedir(), 'Music');
  const dbPath = existing.DB_PATH || './data/kaijin.db';
  const defaultVolume = existing.DEFAULT_VOLUME || String(DEFAULT_VOLUME);

  const envLines = [
    '# Generated by `npm run setup` — Spotibai (Standalone In-Process Audio Engine)',
    '',
    '# Local Loopback Audio Proxy & API (127.0.0.1 loopback only)',
    `BRIDGE_HOST=${formatEnvValue(bridgeHost)}`,
    `BRIDGE_PORT=${formatEnvValue(bridgePort)}`,
    `BRIDGE_TOKEN=${formatEnvValue(bridgeToken)}`,
    '',
    '# Local Audio Library & SQLite Database',
    `MUSIC_DIR=${formatEnvValue(musicDir)}`,
    `DB_PATH=${formatEnvValue(dbPath)}`,
    `DEFAULT_VOLUME=${formatEnvValue(defaultVolume)}`,
    '',
    '# Optional: Custom yt-dlp.exe path override (defaults to bundled infra/bin/yt-dlp.exe)',
    `YTDLP_PATH=${formatEnvValue(existing.YTDLP_PATH || '')}`,
    '',
    '# Optional: Spotify Web API OAuth credentials (for keyword search & exact ISRCs; URL paste works without credentials)',
    `SPOTIFY_CLIENT_ID=${formatEnvValue(existing.SPOTIFY_CLIENT_ID || '')}`,
    `SPOTIFY_CLIENT_SECRET=${formatEnvValue(existing.SPOTIFY_CLIENT_SECRET || '')}`,
    '',
  ];

  fs.writeFileSync(ENV_PATH, envLines.join('\n'), 'utf8');
  ensureDirectories(musicDir);
  console.log(`[setup] Wrote ${ENV_PATH}`);

  const result = await ensureYtDlpBinary();
  if (result.cached) {
    console.log(
      `[setup] Verified cached yt-dlp ${result.version} (${YTDLP_PATH}, SHA-256 OK)`,
    );
  } else {
    console.log(
      `[setup] Downloaded and verified yt-dlp ${result.version} (${YTDLP_PATH}, SHA-256 OK)`,
    );
  }

  console.log('\nSetup complete! Run `npm run dev` to launch Spotibai.\n');
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const self = path.resolve(__filename);
  return process.platform === 'win32'
    ? entry.toLowerCase() === self.toLowerCase()
    : entry === self;
}

if (isDirectExecution()) {
  main().catch((err) => {
    console.error('[setup] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
