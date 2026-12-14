import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const LAVALINK_DIR = __dirname;
export const REPO_ROOT = path.resolve(LAVALINK_DIR, '..', '..');
export const LAVALINK_VERSION = '4.2.2';
export const LAVALINK_JAR_URL = `https://github.com/lavalink-devs/Lavalink/releases/download/${LAVALINK_VERSION}/Lavalink.jar`;
export const LAVALINK_JAR_SHA256 =
  '8cb801e591072c3689fafd71ccf571a95a4ead3cc35dfc045e157d763d89119a';
export const LAVALINK_BIN_DIR = path.join(LAVALINK_DIR, '.bin');
export const LAVALINK_JAR_PATH = path.join(LAVALINK_BIN_DIR, 'Lavalink.jar');
export const BUNDLED_JRE_JAVA = path.join(
  LAVALINK_DIR,
  'jre',
  'bin',
  process.platform === 'win32' ? 'java.exe' : 'java',
);

export interface ResolvedJava {
  binary: string;
  source: string;
  versionLine: string | null;
}

function getJavaVersionLine(binary: string): string | null {
  try {
    const res = spawnSync(binary, ['-version'], { encoding: 'utf8', windowsHide: true });
    const output = `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim();
    if (res.status !== 0 || !output) return null;
    return output.split(/\r?\n/)[0]?.trim() ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolves ONLY the bundled trimmed JRE (`infra/lavalink/jre/bin/java.exe`).
 */
export function resolveBundledJavaBinary(): ResolvedJava {
  if (fs.existsSync(BUNDLED_JRE_JAVA)) {
    return {
      binary: BUNDLED_JRE_JAVA,
      source: 'Bundled jlink JRE',
      versionLine: getJavaVersionLine(BUNDLED_JRE_JAVA),
    };
  }
  return {
    binary: BUNDLED_JRE_JAVA,
    source: 'Bundled jlink JRE (missing)',
    versionLine: null,
  };
}

export function loadOrCreateLavalinkPassword(dataDir: string): string {
  const secretPath = path.join(dataDir, 'lavalink-secret.json');
  try {
    if (fs.existsSync(secretPath)) {
      const parsed = JSON.parse(fs.readFileSync(secretPath, 'utf8')) as { password?: unknown };
      if (typeof parsed.password === 'string' && parsed.password.trim().length >= 16) {
        return parsed.password.trim();
      }
    }
  } catch {
    // Regenerate on unreadable file
  }
  const password = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(secretPath, JSON.stringify({ password }, null, 2) + '\n', 'utf8');
  return password;
}

function computeSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

export async function ensureLavalinkJar(options?: { force?: boolean }): Promise<string> {
  const force = options?.force ?? false;
  if (!force && fs.existsSync(LAVALINK_JAR_PATH)) {
    const stat = fs.statSync(LAVALINK_JAR_PATH);
    if (stat.size > 1_000_000) {
      const actual = computeSha256(LAVALINK_JAR_PATH);
      if (actual === LAVALINK_JAR_SHA256) {
        return LAVALINK_JAR_PATH;
      }
      console.warn(
        `[lavalink] Existing Lavalink.jar checksum mismatch (expected ${LAVALINK_JAR_SHA256}, got ${actual}); re-downloading...`,
      );
    }
  }

  fs.mkdirSync(LAVALINK_BIN_DIR, { recursive: true });
  const tempPath = `${LAVALINK_JAR_PATH}.download`;

  console.log(`[lavalink] Downloading Lavalink v${LAVALINK_VERSION} from ${LAVALINK_JAR_URL}...`);
  const response = await fetch(LAVALINK_JAR_URL, {
    redirect: 'follow',
    headers: { 'User-Agent': 'spotibai-launcher/1.0' },
  });

  if (!response.ok || !response.body) {
    throw new Error(
      `Failed to download Lavalink.jar (HTTP ${response.status} ${response.statusText})`,
    );
  }

  const fileStream = fs.createWriteStream(tempPath);
  try {
    await pipeline(Readable.fromWeb(response.body as never), fileStream);
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }

  const actualHash = computeSha256(tempPath);
  if (actualHash !== LAVALINK_JAR_SHA256) {
    fs.rmSync(tempPath, { force: true });
    throw new Error(
      `Lavalink.jar SHA-256 verification failed! Expected ${LAVALINK_JAR_SHA256}, got ${actualHash}.`,
    );
  }

  fs.renameSync(tempPath, LAVALINK_JAR_PATH);
  const sizeMb = (fs.statSync(LAVALINK_JAR_PATH).size / (1024 * 1024)).toFixed(1);
  console.log(`[lavalink] Verified SHA-256 and saved ${LAVALINK_JAR_PATH} (${sizeMb} MB).`);
  return LAVALINK_JAR_PATH;
}

function canExecuteBinary(binary: string, args: string[] = ['--version']): boolean {
  try {
    const res = spawnSync(binary, args, { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    return res.status === 0;
  } catch {
    return false;
  }
}

function resolveYtDlpBinary(): string | null {
  const explicit = process.env.YTDLP_PATH?.trim();
  if (explicit && (fs.existsSync(explicit) || canExecuteBinary(explicit))) {
    return explicit;
  }

  if (process.platform === 'win32') {
    const wingetCandidate = path.join(
      process.env.LOCALAPPDATA || '',
      'Microsoft',
      'WinGet',
      'Links',
      'yt-dlp.exe',
    );
    if (wingetCandidate && fs.existsSync(wingetCandidate)) {
      return wingetCandidate;
    }
  }

  if (canExecuteBinary('yt-dlp')) {
    return 'yt-dlp';
  }

  return null;
}

async function main(): Promise<void> {
  const envPath = path.join(REPO_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
  }

  const downloadOnly = process.argv.includes('--download-only');
  const jarPath = await ensureLavalinkJar();

  if (downloadOnly) {
    console.log(`[lavalink] Lavalink v${LAVALINK_VERSION} JAR is ready.`);
    return;
  }

  const java = resolveBundledJavaBinary();
  if (!java.versionLine) {
    console.error(
      `[lavalink] Bundled JRE not found at "${java.binary}". Run \`npm run build:jre\` first.`,
    );
    process.exit(1);
  }

  console.log(`[lavalink] Using Java (${java.source}): ${java.binary}`);
  console.log(`[lavalink] ${java.versionLine}`);

  const ytdlpPath = resolveYtDlpBinary();
  const lavasrcYtdlpEnabled =
    process.env.LAVASRC_YTDLP_ENABLED?.trim() || (ytdlpPath ? 'true' : 'false');
  const youtubePluginEnabled =
    process.env.YOUTUBE_PLUGIN_ENABLED?.trim() || (ytdlpPath ? 'false' : 'true');

  const dataDir = path.join(REPO_ROOT, 'data');
  const rawPwd = process.env.LAVALINK_PASSWORD?.trim() || '';
  const lavalinkPassword =
    !rawPwd || rawPwd === 'youshallnotpass'
      ? loadOrCreateLavalinkPassword(dataDir)
      : rawPwd;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LAVALINK_HOST: '127.0.0.1',
    LAVALINK_PORT: process.env.LAVALINK_PORT?.trim() || '2333',
    LAVALINK_PASSWORD: lavalinkPassword,
    LAVASRC_SPOTIFY_ENABLED:
      process.env.SPOTIFY_CLIENT_ID?.trim() && process.env.SPOTIFY_CLIENT_SECRET?.trim()
        ? (process.env.LAVASRC_SPOTIFY_ENABLED?.trim() || 'true')
        : 'false',
    YTDLP_PATH: ytdlpPath || 'yt-dlp',
    LAVASRC_YTDLP_ENABLED: lavasrcYtdlpEnabled,
    YOUTUBE_PLUGIN_ENABLED: youtubePluginEnabled,
  };

  const child = spawn(
    java.binary,
    ['-Xms128m', '-Xmx512m', '-XX:+UseG1GC', '-XX:MaxGCPauseMillis=20', '-jar', jarPath],
    {
      cwd: LAVALINK_DIR,
      env,
      stdio: 'inherit',
      windowsHide: false,
    },
  );

  const forwardSignal = (signal: NodeJS.Signals) => {
    if (!child.killed) {
      child.kill(signal);
    }
  };

  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('error', (err) => {
    console.error(`[lavalink] Failed to start Java process: ${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.exit(0);
    }
    process.exit(code ?? 0);
  });
}

function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

const isDirectRun = process.argv[1] !== undefined && samePath(process.argv[1], __filename);

if (isDirectRun) {
  main().catch((err) => {
    console.error('[lavalink] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
