import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { YTDLP_PATH } from './setup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SHARED_DIST_ENTRY = path.join(REPO_ROOT, 'packages', 'shared', 'dist', 'index.js');
const RE_ZERO_DIR = path.join(REPO_ROOT, 'apps', 're-zero');
const VITE_DEV_URL = 'http://127.0.0.1:5173';

const ANSI = {
  reset: '\x1b[0m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  dim: '\x1b[2m',
} as const;

const managedChildren: ChildProcess[] = [];
let shuttingDown = false;

function logPrefixed(tag: string, color: string, chunk: Buffer | string, isErr = false): void {
  const text = chunk.toString();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') continue;
    const formatted = `${color}[${tag}]${ANSI.reset} ${line}\n`;
    if (isErr) {
      process.stderr.write(formatted);
    } else {
      process.stdout.write(formatted);
    }
  }
}

function runNpmSync(npmArgs: string[], env: NodeJS.ProcessEnv = process.env): number {
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const res = spawnSync(comspec, ['/d', '/s', '/c', 'npm.cmd', ...npmArgs], {
      cwd: REPO_ROOT,
      env,
      stdio: 'inherit',
      shell: false,
    });
    return res.status ?? 1;
  }
  const res = spawnSync('npm', npmArgs, {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
    shell: false,
  });
  return res.status ?? 1;
}

async function waitForHttpReady(url: string, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (Date.now() < deadline) {
    if (shuttingDown) {
      throw new Error(`Aborted while waiting for ${label}`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.status < 500) {
        return;
      }
    } catch {
      // Not ready yet
    } finally {
      clearTimeout(timer);
    }
    attempt += 1;
    if (attempt % 10 === 0) {
      logPrefixed('dev', ANSI.dim, `Waiting for ${label} at ${url} ...`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${label} at ${url}`);
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (res.status !== 0) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already exited processes
      }
    }
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already exited processes
    }
  }
}

function shutdown(exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logPrefixed('dev', ANSI.yellow, 'Shutting down all processes...');
  for (const child of [...managedChildren].reverse()) {
    killProcessTree(child);
  }
  process.exit(exitCode);
}

function spawnTagged(
  tag: string,
  color: string,
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ChildProcess {
  const child = spawn(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });

  managedChildren.push(child);

  child.stdout?.on('data', (chunk: Buffer) => logPrefixed(tag, color, chunk, false));
  child.stderr?.on('data', (chunk: Buffer) => logPrefixed(tag, color, chunk, true));

  child.on('error', (err) => {
    logPrefixed(tag, ANSI.red, `Failed to start: ${err.message}`, true);
  });

  return child;
}

function spawnNpmTagged(
  tag: string,
  color: string,
  npmArgs: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ChildProcess {
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawnTagged(tag, color, comspec, ['/d', '/s', '/c', 'npm.cmd', ...npmArgs], {
      cwd: options.cwd,
      env: options.env,
    });
  }
  return spawnTagged(tag, color, 'npm', npmArgs, {
    cwd: options.cwd,
    env: options.env,
  });
}

function resolveElectronBinary(): string {
  const requireFromRoot = createRequire(path.join(REPO_ROOT, 'package.json'));
  const resolved = requireFromRoot('electron') as unknown;
  if (typeof resolved !== 'string' || !fs.existsSync(resolved)) {
    throw new Error(
      'Unable to locate the Electron binary. Run `npm install` at the repository root.',
    );
  }
  return resolved;
}

async function main(): Promise<void> {
  const envPath = path.join(REPO_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
  } else {
    logPrefixed(
      'dev',
      ANSI.yellow,
      'Warning: root .env not found. Run `npm run setup` to download pinned yt-dlp.exe and create config.',
    );
  }

  if (!fs.existsSync(YTDLP_PATH)) {
    logPrefixed(
      'dev',
      ANSI.yellow,
      'Warning: infra/bin/yt-dlp.exe not found. Fallback extraction will be unavailable until you run `npm run setup`.',
    );
  }

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  // Ensure @kaijin-re-zero/shared is built before starting workspaces
  if (!fs.existsSync(SHARED_DIST_ENTRY)) {
    logPrefixed('dev', ANSI.green, 'Building @kaijin-re-zero/shared (dist/ missing)...');
    const code = runNpmSync(['run', 'build:shared']);
    if (code !== 0) {
      throw new Error(`build:shared failed with exit code ${code}`);
    }
  }

  const standaloneBackend = process.argv.includes('--standalone-backend');
  const noReZero = process.argv.includes('--no-re-zero');

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SPOTIBAI_PROJECT_ROOT: REPO_ROOT,
    ...(standaloneBackend ? { SPOTIBAI_EXTERNAL_BACKEND: '1' } : {}),
  };

  // Optional: standalone backend server (by default, Electron main hosts the audio engine in-process)
  if (standaloneBackend) {
    logPrefixed('dev', ANSI.green, 'Launching standalone Kaijin backend (--standalone-backend)...');
    const kaijinChild = spawnNpmTagged(
      'kaijin',
      ANSI.cyan,
      ['--workspace=@kaijin-re-zero/kaijin', 'run', 'dev'],
      { env: childEnv },
    );

    kaijinChild.on('exit', (code) => {
      if (!shuttingDown) {
        logPrefixed('kaijin', ANSI.red, `Exited with code ${code ?? 0}`, code !== 0);
      }
    });
  }

  if (!noReZero) {
    logPrefixed('dev', ANSI.green, 'Building Spotibai Electron main & preload bundles...');
    const electronBuildCode = runNpmSync(
      ['--workspace=@kaijin-re-zero/re-zero', 'run', 'build:electron'],
      childEnv,
    );
    if (electronBuildCode !== 0) {
      throw new Error(`Re-Zero build:electron failed with exit code ${electronBuildCode}`);
    }

    logPrefixed('dev', ANSI.green, `Starting Spotibai Vite dev server at ${VITE_DEV_URL}...`);
    const viteChild = spawnNpmTagged(
      'vite',
      ANSI.blue,
      ['--workspace=@kaijin-re-zero/re-zero', 'run', 'dev:renderer'],
      { env: childEnv },
    );

    viteChild.on('exit', (code) => {
      if (!shuttingDown) {
        logPrefixed('vite', ANSI.red, `Exited unexpectedly with code ${code ?? 0}`, true);
        shutdown(code ?? 1);
      }
    });

    await waitForHttpReady(VITE_DEV_URL, 'Spotibai Vite server');

    const electronBin = resolveElectronBinary();
    logPrefixed(
      'dev',
      ANSI.green,
      standaloneBackend
        ? 'Launching Spotibai Electron desktop client (external backend mode)...'
        : 'Launching Spotibai Electron desktop client (in-process audio engine)...',
    );
    const electronChild = spawnTagged('re-zero', ANSI.magenta, electronBin, ['.'], {
      cwd: RE_ZERO_DIR,
      env: {
        ...childEnv,
        VITE_DEV_SERVER_URL: VITE_DEV_URL,
      },
    });

    electronChild.on('exit', (code) => {
      if (!shuttingDown) {
        logPrefixed(
          're-zero',
          ANSI.magenta,
          `Closed (exit code ${code ?? 0}). Stopping dev suite...`,
        );
        shutdown(code ?? 0);
      }
    });
  }
}

main().catch((err) => {
  logPrefixed('dev', ANSI.red, err instanceof Error ? err.message : String(err), true);
  shutdown(1);
});
