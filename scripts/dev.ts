import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SHARED_DIST_ENTRY = path.join(REPO_ROOT, 'packages', 'shared', 'dist', 'index.js');
const RE_ZERO_DIR = path.join(REPO_ROOT, 'apps', 're-zero');
const LAVALINK_DIR = path.join(REPO_ROOT, 'infra', 'lavalink');
const DOCKER_COMPOSE_FILE = path.join(LAVALINK_DIR, 'docker-compose.yml');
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

function isDockerAvailable(): boolean {
  try {
    const res = spawnSync('docker', ['info'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

async function checkLavalinkVersion(
  host: string,
  port: string,
  password: string,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`http://${host}:${port}/version`, {
      headers: { Authorization: password },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return (await res.text()).trim();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForLavalink(
  host: string,
  port: string,
  password: string,
  timeoutMs = 90_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (Date.now() < deadline) {
    if (shuttingDown) {
      throw new Error('Aborted while waiting for Lavalink');
    }
    const version = await checkLavalinkVersion(host, port, password);
    if (version) {
      return version;
    }
    attempt += 1;
    if (attempt % 5 === 0) {
      logPrefixed('dev', ANSI.dim, `Waiting for Lavalink at http://${host}:${port}/version ...`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  throw new Error(
    `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Lavalink at http://${host}:${port}/version`,
  );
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

function resolveLavalinkMode(): 'docker' | 'local' {
  const configured = (process.env.LAVALINK_MODE || 'auto').trim().toLowerCase();
  if (configured === 'docker') {
    if (!isDockerAvailable()) {
      throw new Error(
        'LAVALINK_MODE=docker is set, but Docker is not running. Start Docker Desktop or set LAVALINK_MODE=local in .env.',
      );
    }
    return 'docker';
  }
  if (configured === 'local') {
    return 'local';
  }
  return isDockerAvailable() ? 'docker' : 'local';
}

async function main(): Promise<void> {
  const envPath = path.join(REPO_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
  } else {
    logPrefixed(
      'dev',
      ANSI.yellow,
      'Warning: root .env not found. Run `npm run setup` to download Lavalink/JRE and create config.',
    );
  }

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  // Ensure @kaijin-re-zero/shared is built before starting any workspace
  if (!fs.existsSync(SHARED_DIST_ENTRY)) {
    logPrefixed('dev', ANSI.green, 'Building @kaijin-re-zero/shared (dist/ missing)...');
    const code = runNpmSync(['run', 'build:shared']);
    if (code !== 0) {
      throw new Error(`build:shared failed with exit code ${code}`);
    }
  }

  const lavalinkHost = process.env.LAVALINK_HOST?.trim() || '127.0.0.1';
  const lavalinkPort = process.env.LAVALINK_PORT?.trim() || '2333';
  const lavalinkPassword = process.env.LAVALINK_PASSWORD?.trim() || '';
  const lavalinkOnly = process.argv.includes('--lavalink-only');
  const noReZero = process.argv.includes('--no-re-zero');

  const resolvedMode = resolveLavalinkMode();
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LAVALINK_MODE: resolvedMode,
    LAVALINK_HOST: lavalinkHost,
    LAVALINK_PORT: lavalinkPort,
    LAVALINK_PASSWORD: lavalinkPassword,
  };

  // 1. Start or reuse Lavalink v4
  const existingVersion = await checkLavalinkVersion(lavalinkHost, lavalinkPort, lavalinkPassword);
  if (existingVersion) {
    logPrefixed(
      'dev',
      ANSI.green,
      `Reusing already-running Lavalink v${existingVersion} at http://${lavalinkHost}:${lavalinkPort}`,
    );
  } else if (resolvedMode === 'docker') {
    logPrefixed('dev', ANSI.green, 'Starting Lavalink via Docker Compose...');
    const composeRes = spawnSync(
      'docker',
      ['compose', '-f', DOCKER_COMPOSE_FILE, 'up', '-d'],
      {
        cwd: LAVALINK_DIR,
        env: childEnv,
        stdio: 'inherit',
      },
    );
    if (composeRes.status !== 0) {
      throw new Error(`docker compose up failed with exit code ${composeRes.status}`);
    }
    const version = await waitForLavalink(lavalinkHost, lavalinkPort, lavalinkPassword);
    logPrefixed('dev', ANSI.green, `Lavalink v${version} (Docker) is ready!`);
  } else {
    logPrefixed('dev', ANSI.green, 'Starting Lavalink locally with Java 21...');
    const lavalinkChild = spawnNpmTagged('lavalink', ANSI.yellow, ['run', 'lavalink:local'], {
      env: childEnv,
    });

    lavalinkChild.on('exit', (code) => {
      if (!shuttingDown) {
        logPrefixed(
          'lavalink',
          ANSI.red,
          `Exited unexpectedly with code ${code ?? 'unknown'}`,
          true,
        );
        shutdown(code ?? 1);
      }
    });

    const version = await waitForLavalink(lavalinkHost, lavalinkPort, lavalinkPassword);
    logPrefixed('dev', ANSI.green, `Lavalink v${version} (local Java 21) is ready!`);
  }

  if (lavalinkOnly) {
    logPrefixed('dev', ANSI.green, 'Running in --lavalink-only mode. Press Ctrl+C to stop.');
    return;
  }

  // 2. Start Kaijin (local audio bridge + SQLite on 127.0.0.1:4789)
  logPrefixed('dev', ANSI.green, 'Launching Kaijin local bridge...');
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

  // 3. Build Re-Zero Electron bundle, start Vite, wait for 127.0.0.1:5173, launch Electron
  if (!noReZero) {
    logPrefixed('dev', ANSI.green, 'Building Re-Zero Electron main & preload bundles...');
    const electronBuildCode = runNpmSync(
      ['--workspace=@kaijin-re-zero/re-zero', 'run', 'build:electron'],
      childEnv,
    );
    if (electronBuildCode !== 0) {
      throw new Error(`Re-Zero build:electron failed with exit code ${electronBuildCode}`);
    }

    logPrefixed('dev', ANSI.green, `Starting Re-Zero Vite dev server at ${VITE_DEV_URL}...`);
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

    await waitForHttpReady(VITE_DEV_URL, 'Re-Zero Vite server');

    const electronBin = resolveElectronBinary();
    logPrefixed('dev', ANSI.green, 'Launching Re-Zero Electron desktop client...');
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
