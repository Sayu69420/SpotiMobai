import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import {
  parseBridgeHealthResponse,
  parseLavalinkInfoResponse,
  verifyBridgeHealth,
  verifyLavalinkInfo,
  type BridgeHealthCheckResult,
  type LavalinkInfoCheckResult,
} from './readinessGate';

export {
  parseBridgeHealthResponse,
  parseLavalinkInfoResponse,
  verifyBridgeHealth,
  verifyLavalinkInfo,
  type BridgeHealthCheckResult,
  type LavalinkInfoCheckResult,
};

export type BackendStartupStage =
  | 'starting-lavalink'
  | 'connecting'
  | 'verifying'
  | 'connected'
  | 'retrying'
  | 'failed';

export type BackendErrorCode =
  | 'JRE_MISSING'
  | 'JAR_MISSING'
  | 'PORT_IN_USE'
  | 'TIMEOUT'
  | 'SPAWN_ERROR'
  | null;

export interface BackendStartupStatus {
  stage: BackendStartupStage;
  message: string;
  attempt?: number;
  maxAttempts?: number;
  reason?: string | null;
  code?: BackendErrorCode;
  lavalinkPort?: number;
  lavalinkVersion?: string | null;
  sourceManagersCount?: number;
}

interface PidRecord {
  pid: number;
  startedAt: string;
  kind: 'lavalink' | 'backend';
}

function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).replace(/\\\\/g, '\\');
    }
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

function canExecute(binary: string, args: string[] = ['--version']): boolean {
  try {
    const res = spawnSync(binary, args, {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function resolveProjectRoot(): string | null {
  const exeDir = path.dirname(app.getPath('exe'));
  const candidates = Array.from(
    new Set(
      [
        process.env.SPOTIBAI_PROJECT_ROOT?.trim() || '',
        process.resourcesPath || '',
        path.resolve(exeDir, '..', '..'),
        path.resolve(process.cwd(), '..', '..'),
        process.cwd(),
        path.resolve(__dirname, '..', '..', '..'),
      ].filter(Boolean),
    ),
  );

  for (const dir of candidates) {
    const lavalinkCfg = path.join(dir, 'infra', 'lavalink', 'application.yml');
    const packagedCfg = path.join(dir, 'lavalink', 'application.yml');
    if (fs.existsSync(lavalinkCfg) || fs.existsSync(packagedCfg)) {
      return dir;
    }
  }

  return null;
}

function resolveLavalinkPaths(projectRoot: string): {
  lavalinkDir: string;
  jarPath: string;
  bundledJavaPath: string;
} {
  const exeName = process.platform === 'win32' ? 'java.exe' : 'java';

  // Packaged layout: <resourcesPath>/lavalink/{Lavalink.jar, application.yml, jre/bin/java.exe}
  const packagedDir = path.join(projectRoot, 'lavalink');
  if (fs.existsSync(path.join(packagedDir, 'application.yml'))) {
    const jarCandidate = fs.existsSync(path.join(packagedDir, 'Lavalink.jar'))
      ? path.join(packagedDir, 'Lavalink.jar')
      : path.join(packagedDir, '.bin', 'Lavalink.jar');
    return {
      lavalinkDir: packagedDir,
      jarPath: jarCandidate,
      bundledJavaPath: path.join(packagedDir, 'jre', 'bin', exeName),
    };
  }

  // Dev repo layout: <repoRoot>/infra/lavalink/{.bin/Lavalink.jar, application.yml, jre/bin/java.exe}
  const devDir = path.join(projectRoot, 'infra', 'lavalink');
  return {
    lavalinkDir: devDir,
    jarPath: path.join(devDir, '.bin', 'Lavalink.jar'),
    bundledJavaPath: path.join(devDir, 'jre', 'bin', exeName),
  };
}

function resolveNodeBinary(): string | null {
  if (canExecute('node', ['-v'])) return 'node';
  return null;
}

function resolveBackendRuntime(projectRoot: string): {
  executable: string;
  entryScript: string;
  useElectronAsNode: boolean;
  extraNodePath?: string;
} | null {
  // 1. Self-contained packaged backend: <resourcesPath>/backend/server.cjs (zero Node.js required)
  const packagedDir = path.join(projectRoot, 'backend');
  const packagedEntry = path.join(packagedDir, 'server.cjs');
  if (fs.existsSync(packagedEntry)) {
    return {
      executable: process.execPath,
      entryScript: packagedEntry,
      useElectronAsNode: true,
      extraNodePath: path.join(packagedDir, 'vendor'),
    };
  }

  // 2. Dev repo layout: <repoRoot>/apps/kaijin/dist/index.js
  const devEntry = path.join(projectRoot, 'apps', 'kaijin', 'dist', 'index.js');
  if (fs.existsSync(devEntry)) {
    const nodeBin = resolveNodeBinary();
    if (nodeBin) {
      return {
        executable: nodeBin,
        entryScript: devEntry,
        useElectronAsNode: false,
      };
    }
    // Fallback to Electron's embedded Node runtime if host Node is not on PATH
    return {
      executable: process.execPath,
      entryScript: devEntry,
      useElectronAsNode: true,
    };
  }

  return null;
}

function resolveYtDlpBinary(envMap: Record<string, string>): string | null {
  const explicit = (envMap.YTDLP_PATH || process.env.YTDLP_PATH || '').trim();
  if (explicit && (fs.existsSync(explicit) || canExecute(explicit))) {
    return explicit;
  }

  if (process.platform === 'win32') {
    const winget = path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'Microsoft',
      'WinGet',
      'Links',
      'yt-dlp.exe',
    );
    if (fs.existsSync(winget)) return winget;
  }

  return canExecute('yt-dlp') ? 'yt-dlp' : null;
}

function loadOrCreateLavalinkPassword(dataDir: string): string {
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
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(secretPath, JSON.stringify({ password }, null, 2) + '\n', 'utf8');
  } catch {
    // Ignore write failure in read-only env
  }
  return password;
}

function isPortAvailable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, host);
  });
}

async function findAvailableLoopbackPort(preferredPort: number): Promise<number | null> {
  for (let p = preferredPort; p <= preferredPort + 20; p += 1) {
    if (await isPortAvailable(p, '127.0.0.1')) {
      return p;
    }
  }
  // Fall back to OS-assigned ephemeral loopback port
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(null));
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : null;
      srv.close(() => resolve(port));
    });
  });
}

async function probeBridgeLavalinkPort(
  cleanBridgeUrl: string,
  bridgeToken: string,
): Promise<number | null> {
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (bridgeToken) headers['X-Kaijin-Token'] = bridgeToken;
    const res = await fetch(`${cleanBridgeUrl}/api/settings`, {
      headers,
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { lavalinkPort?: unknown };
    if (typeof data?.lavalinkPort === 'number' && data.lavalinkPort > 0 && data.lavalinkPort <= 65535) {
      return data.lavalinkPort;
    }
    return null;
  } catch {
    return null;
  }
}

function killPidTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Ignore already exited
    }
  }
}

function killProcessTree(child: ChildProcess | null): void {
  if (!child || !child.pid || child.exitCode !== null) return;
  killPidTree(child.pid);
  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore already exited
  }
}

function isLikelyOurJavaProcess(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    const res = spawnSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 4000 },
    );
    const out = (res.stdout || '').toLowerCase();
    return out.includes('java.exe') || out.includes('javaw.exe');
  } catch {
    return false;
  }
}

const MAX_RECENT_LOGS = 120;

export class BackendManager {
  private lavalinkChild: ChildProcess | null = null;
  private kaijinChild: ChildProcess | null = null;
  private logStream: fs.WriteStream | null = null;
  private logFilePath: string | null = null;
  private recentLogs: string[] = [];
  private sensitiveTokens: string[] = [];
  private runGeneration = 0;
  private stopped = false;
  private started = false;
  private lavalinkPidFile: string | null = null;
  private backendPidFile: string | null = null;
  private status: BackendStartupStatus = {
    stage: 'starting-lavalink',
    message: 'Starting local Lavalink audio engine…',
    attempt: 0,
    reason: null,
    code: null,
  };
  private readonly onStatusChange?: (status: BackendStartupStatus) => void;

  constructor(onStatusChange?: (status: BackendStartupStatus) => void) {
    this.onStatusChange = onStatusChange;
  }

  getStatus(): BackendStartupStatus {
    return { ...this.status };
  }

  getRecentLogs(limit = 100): string[] {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    if (this.recentLogs.length > 0) {
      return this.recentLogs.slice(-safeLimit);
    }
    const candidatePath =
      this.logFilePath ||
      (() => {
        try {
          return path.join(app.getPath('userData'), 'spotibai-backend.log');
        } catch {
          return null;
        }
      })();
    if (!candidatePath) return [];
    try {
      if (!fs.existsSync(candidatePath)) return [];
      const raw = fs.readFileSync(candidatePath, 'utf8');
      const lines = raw
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0);
      return lines.slice(-safeLimit);
    } catch {
      return [];
    }
  }

  private registerSensitiveToken(token: string | undefined | null): void {
    const trimmed = (token ?? '').trim();
    if (trimmed.length >= 8 && !this.sensitiveTokens.includes(trimmed)) {
      this.sensitiveTokens.push(trimmed);
    }
  }

  private redactSensitive(line: string): string {
    let out = line;
    for (const secret of this.sensitiveTokens) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }

  private setStatus(next: BackendStartupStatus): void {
    this.status = { ...next };
    this.onStatusChange?.({ ...this.status });
  }

  private writeLog(line: string): void {
    const ts = new Date().toISOString();
    const formatted = `[${ts}] ${this.redactSensitive(line)}`;
    this.recentLogs.push(formatted);
    if (this.recentLogs.length > MAX_RECENT_LOGS) {
      this.recentLogs.splice(0, this.recentLogs.length - MAX_RECENT_LOGS);
    }
    if (!this.logStream || this.logStream.destroyed) return;
    this.logStream.write(`${formatted}\n`);
  }

  private pipeChildLogs(tag: string, child: ChildProcess): void {
    const writeChunk = (chunk: Buffer) => {
      const text = chunk.toString();
      for (const raw of text.split(/\r?\n/)) {
        if (!raw) continue;
        this.writeLog(`[${tag}] ${raw}`);
      }
    };
    child.stdout?.on('data', writeChunk);
    child.stderr?.on('data', writeChunk);
  }

  private writePidFile(filePath: string, pid: number, kind: 'lavalink' | 'backend'): void {
    try {
      const record: PidRecord = { pid, startedAt: new Date().toISOString(), kind };
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(record), 'utf8');
    } catch {
      // Ignore PID file write errors
    }
  }

  private removePidFile(filePath: string | null): void {
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // Ignore
    }
  }

  /**
   * Cleans up any orphaned Lavalink Java process left behind after an unexpected crash or force-quit.
   */
  private cleanupOrphanedProcesses(runtimeDir: string): void {
    const llPidPath = path.join(runtimeDir, 'lavalink.pid');
    try {
      if (fs.existsSync(llPidPath)) {
        const parsed = JSON.parse(fs.readFileSync(llPidPath, 'utf8')) as Partial<PidRecord>;
        if (typeof parsed.pid === 'number' && isLikelyOurJavaProcess(parsed.pid)) {
          this.writeLog(`Cleaning up orphaned Lavalink process (PID ${parsed.pid}) from previous session.`);
          killPidTree(parsed.pid);
        }
        fs.unlinkSync(llPidPath);
      }
    } catch {
      // Ignore malformed stale PID file
    }
  }

  private isAborted(gen: number): boolean {
    return this.stopped || this.runGeneration !== gen;
  }

  private async runDevReadinessGate(
    gen: number,
    cleanBridgeUrl: string,
    bridgeToken: string,
  ): Promise<void> {
    const healthUrl = `${cleanBridgeUrl}/api/health`;
    const projectRoot = resolveProjectRoot();
    const envMap =
      projectRoot && fs.existsSync(path.join(projectRoot, '.env'))
        ? parseEnvFile(fs.readFileSync(path.join(projectRoot, '.env'), 'utf8'))
        : {};
    const lavalinkHost = '127.0.0.1';
    const configuredPort =
      Number.parseInt(process.env.LAVALINK_PORT || envMap.LAVALINK_PORT || '2333', 10) || 2333;
    const lavalinkPassword = (
      process.env.LAVALINK_PASSWORD ||
      envMap.LAVALINK_PASSWORD ||
      ''
    ).trim();
    this.registerSensitiveToken(lavalinkPassword);
    this.registerSensitiveToken(bridgeToken);

    const maxAttempts = 30;
    let attempt = 0;
    let lavalinkVerified: LavalinkInfoCheckResult | null = null;
    let lastReason: string | null = null;
    let effectivePort = configuredPort;

    this.writeLog(`Dev mode readiness gate: checking ${healthUrl} and Lavalink on 127.0.0.1:${effectivePort}`);

    while (attempt < maxAttempts && !this.isAborted(gen)) {
      attempt += 1;

      if (!lavalinkVerified && lavalinkPassword) {
        if (attempt > 1) {
          this.setStatus({
            stage: attempt <= 4 ? 'connecting' : 'retrying',
            message:
              attempt <= 4
                ? 'Connecting to Lavalink audio engine…'
                : `Retrying Lavalink connection (${attempt}/${maxAttempts})…`,
            attempt,
            maxAttempts,
            lavalinkPort: effectivePort,
          });
        }
        const probedPort = await probeBridgeLavalinkPort(cleanBridgeUrl, bridgeToken);
        if (probedPort) effectivePort = probedPort;
        const infoRes = await verifyLavalinkInfo(lavalinkHost, effectivePort, lavalinkPassword, 2500);
        if (this.isAborted(gen)) return;
        if (infoRes.ok) {
          lavalinkVerified = infoRes;
          this.writeLog(
            `Gate 2 verified (dev): Lavalink v${infoRes.version} (${infoRes.sourceManagers.length} source manager(s): ${infoRes.sourceManagers.join(', ')})`,
          );
        } else {
          lastReason = infoRes.reason ?? 'Lavalink /v4/info check failed.';
        }
      }

      if (lavalinkVerified || !lavalinkPassword) {
        this.setStatus({
          stage: 'verifying',
          message: 'Verifying audio engine…',
          attempt,
          maxAttempts,
          lavalinkPort: effectivePort,
          lavalinkVersion: lavalinkVerified?.version ?? null,
          sourceManagersCount: lavalinkVerified?.sourceManagers.length,
        });
        const healthRes = await verifyBridgeHealth(healthUrl, 2500);
        if (this.isAborted(gen)) return;
        if (healthRes.ok && healthRes.lavalinkConnected) {
          this.writeLog(
            `Gate 3 verified (dev): /api/health ok=true & lavalinkConnected=true on attempt ${attempt}.`,
          );
          this.setStatus({
            stage: 'connected',
            message: 'Audio engine ready.',
            attempt,
            lavalinkPort: effectivePort,
            lavalinkVersion: lavalinkVerified?.version ?? null,
            sourceManagersCount: lavalinkVerified?.sourceManagers.length,
          });
          return;
        }
        lastReason = healthRes.reason ?? 'Backend /api/health reported Lavalink disconnected.';
      }

      const backoffMs = Math.min(1600, 350 + attempt * 100);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }

    if (!this.isAborted(gen)) {
      this.writeLog(`Dev readiness gate timed out: ${lastReason ?? 'no response'}`);
      this.setStatus({
        stage: 'failed',
        message: 'Could not verify local audio engine.',
        reason:
          lastReason ||
          `Lavalink or local audio bridge did not report ready after ${maxAttempts} attempts.`,
        code: 'TIMEOUT',
        attempt,
        maxAttempts,
        lavalinkPort: effectivePort,
      });
    }
  }

  async ensureStarted(bridgeUrl: string, bridgeToken = ''): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    const gen = ++this.runGeneration;

    this.setStatus({
      stage: 'starting-lavalink',
      message: 'Starting local Lavalink audio server…',
      attempt: 0,
      reason: null,
      code: null,
    });

    const cleanBridgeUrl = bridgeUrl.replace(/\/+$/, '');
    const healthUrl = `${cleanBridgeUrl}/api/health`;
    this.registerSensitiveToken(bridgeToken);

    // In `npm run dev`, scripts/dev.ts manages Lavalink & backend directly — still enforce strict readiness gates!
    if (process.env.VITE_DEV_SERVER_URL) {
      await this.runDevReadinessGate(gen, cleanBridgeUrl, bridgeToken);
      return;
    }

    const userDataDir = app.getPath('userData');
    this.lavalinkPidFile = path.join(userDataDir, 'lavalink.pid');
    this.backendPidFile = path.join(userDataDir, 'backend.pid');
    this.logFilePath = path.join(userDataDir, 'spotibai-backend.log');

    try {
      fs.mkdirSync(userDataDir, { recursive: true });
      this.logStream = fs.createWriteStream(this.logFilePath, {
        flags: 'w',
      });
    } catch {
      this.logStream = null;
    }

    this.cleanupOrphanedProcesses(userDataDir);

    const projectRoot = resolveProjectRoot();
    if (!projectRoot) {
      this.writeLog('Could not locate bundled Lavalink configuration in any candidate root.');
      this.setStatus({
        stage: 'failed',
        message: 'Local audio backend files not found.',
        reason: 'Could not locate bundled Lavalink configuration.',
        code: 'JAR_MISSING',
      });
      return;
    }

    const envPath = path.join(projectRoot, '.env');
    const envMap = fs.existsSync(envPath)
      ? parseEnvFile(fs.readFileSync(envPath, 'utf8'))
      : {};

    const lavalinkHost = '127.0.0.1';
    const preferredPort = Number.parseInt(envMap.LAVALINK_PORT || '2333', 10) || 2333;
    const rawPwd = (envMap.LAVALINK_PASSWORD || '').trim();
    const lavalinkPassword =
      !rawPwd || rawPwd === 'youshallnotpass'
        ? loadOrCreateLavalinkPassword(userDataDir)
        : rawPwd;
    this.registerSensitiveToken(lavalinkPassword);
    this.registerSensitiveToken(envMap.BRIDGE_TOKEN);

    // Check whether an already-running backend + Lavalink already passes ALL strict gates (e.g. keepBackendRunning)
    const existingBridge = await verifyBridgeHealth(healthUrl, 1500);
    if (this.isAborted(gen)) return;
    if (existingBridge.ok && existingBridge.lavalinkConnected) {
      const existingPort =
        (await probeBridgeLavalinkPort(cleanBridgeUrl, bridgeToken)) ?? preferredPort;
      const existingLl = await verifyLavalinkInfo(lavalinkHost, existingPort, lavalinkPassword, 1500);
      if (this.isAborted(gen)) return;
      if (existingLl.ok) {
        this.writeLog(
          `Reusing verified local audio engine: Lavalink v${existingLl.version} on ${lavalinkHost}:${existingPort} (${existingLl.sourceManagers.length} source manager(s)) and healthy backend.`,
        );
        this.setStatus({
          stage: 'connected',
          message: 'Audio engine ready.',
          lavalinkPort: existingPort,
          lavalinkVersion: existingLl.version,
          sourceManagersCount: existingLl.sourceManagers.length,
        });
        return;
      }
    }

    const reusingExistingBackend = existingBridge.ok;
    const { lavalinkDir, jarPath, bundledJavaPath } = resolveLavalinkPaths(projectRoot);
    const ytdlpBin = resolveYtDlpBinary(envMap);

    // Always use bundled JRE — never system Java
    if (!fs.existsSync(bundledJavaPath)) {
      this.writeLog(`Bundled JRE missing at ${bundledJavaPath}`);
      this.setStatus({
        stage: 'failed',
        message: 'Bundled Java runtime is missing.',
        reason:
          'The bundled JRE required for Lavalink was not found. Run `npm run setup` or reinstall Spotibai.',
        code: 'JRE_MISSING',
      });
      return;
    }

    if (!fs.existsSync(jarPath)) {
      this.writeLog(`Lavalink JAR missing at ${jarPath}`);
      this.setStatus({
        stage: 'failed',
        message: 'Lavalink server JAR is missing.',
        reason: 'Lavalink.jar was not found. Run `npm run setup` or reinstall Spotibai.',
        code: 'JAR_MISSING',
      });
      return;
    }

    // Port conflict detection & automatic loopback fallback
    let effectivePort = preferredPort;
    let reusingExistingLavalink = false;
    let preverifiedLavalink: LavalinkInfoCheckResult | null = null;
    const preferredFree = await isPortAvailable(preferredPort, lavalinkHost);
    if (this.isAborted(gen)) return;
    if (!preferredFree) {
      const ownAlive = await verifyLavalinkInfo(lavalinkHost, preferredPort, lavalinkPassword, 1800);
      if (this.isAborted(gen)) return;
      if (ownAlive.ok) {
        reusingExistingLavalink = true;
        preverifiedLavalink = ownAlive;
        this.writeLog(
          `Reusing verified local Lavalink v${ownAlive.version} on ${lavalinkHost}:${preferredPort}`,
        );
      } else {
        const fallback = await findAvailableLoopbackPort(preferredPort + 1);
        if (this.isAborted(gen)) return;
        if (!fallback) {
          this.writeLog(`Port ${preferredPort} occupied and no fallback loopback port available.`);
          this.setStatus({
            stage: 'failed',
            message: `Port ${preferredPort} is already in use.`,
            reason: `Port ${preferredPort} is occupied by another application and no fallback loopback port could be bound.`,
            code: 'PORT_IN_USE',
          });
          return;
        }
        this.writeLog(
          `Port ${preferredPort} is in use by another process; falling back to ${lavalinkHost}:${fallback}`,
        );
        effectivePort = fallback;
      }
    }

    const childState: {
      lavalinkSpawnError: string | null;
      lavalinkPrematureExit: { code: number | null; signal: NodeJS.Signals | null } | null;
      backendPrematureExit: { code: number | null; signal: NodeJS.Signals | null } | null;
    } = {
      lavalinkSpawnError: null,
      lavalinkPrematureExit: null,
      backendPrematureExit: null,
    };

    // GATE 1: Spawn bundled JRE 21 + Lavalink.jar bound to 127.0.0.1:<effectivePort>
    if (!reusingExistingLavalink) {
      this.setStatus({
        stage: 'starting-lavalink',
        message: 'Starting local Lavalink audio server…',
        lavalinkPort: effectivePort,
      });

      const spotifyEnabled =
        envMap.SPOTIFY_CLIENT_ID?.trim() && envMap.SPOTIFY_CLIENT_SECRET?.trim()
          ? envMap.LAVASRC_SPOTIFY_ENABLED?.trim() || 'true'
          : 'false';
      const lavasrcYtdlpEnabled =
        envMap.LAVASRC_YTDLP_ENABLED?.trim() || (ytdlpBin ? 'true' : 'false');
      const youtubePluginEnabled =
        envMap.YOUTUBE_PLUGIN_ENABLED?.trim() || (ytdlpBin ? 'false' : 'true');

      this.writeLog(
        `Gate 1: Spawning Lavalink v4 via bundled JRE (${bundledJavaPath}) on ${lavalinkHost}:${effectivePort}`,
      );
      const child = spawn(
        bundledJavaPath,
        ['-Xms128m', '-Xmx512m', '-XX:+UseG1GC', '-XX:MaxGCPauseMillis=20', '-jar', jarPath],
        {
          cwd: lavalinkDir,
          env: {
            ...process.env,
            ...envMap,
            LAVALINK_HOST: lavalinkHost,
            LAVALINK_PORT: String(effectivePort),
            LAVALINK_PASSWORD: lavalinkPassword,
            LAVASRC_SPOTIFY_ENABLED: spotifyEnabled,
            YTDLP_PATH: ytdlpBin || 'yt-dlp',
            LAVASRC_YTDLP_ENABLED: lavasrcYtdlpEnabled,
            YOUTUBE_PLUGIN_ENABLED: youtubePluginEnabled,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      this.lavalinkChild = child;

      if (child.pid && this.lavalinkPidFile) {
        this.writePidFile(this.lavalinkPidFile, child.pid, 'lavalink');
      }

      this.pipeChildLogs('lavalink', child);
      child.on('error', (err) => {
        childState.lavalinkSpawnError = err.message;
        this.writeLog(`[lavalink] Spawn error: ${err.message}`);
        if (!this.isAborted(gen)) {
          this.setStatus({
            stage: 'failed',
            message: 'Failed to launch Lavalink.',
            reason: err.message,
            code: 'SPAWN_ERROR',
            lavalinkPort: effectivePort,
          });
        }
      });
      child.on('exit', (code, signal) => {
        this.writeLog(`[lavalink] Process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
        if (!this.isAborted(gen)) {
          childState.lavalinkPrematureExit = { code, signal };
        }
      });
    }

    if (this.isAborted(gen)) return;

    // Start local backend bridge (packaged CJS via Electron Node or dev ESM via Node)
    if (!reusingExistingBackend) {
      const backendRuntime = resolveBackendRuntime(projectRoot);
      if (!backendRuntime) {
        this.writeLog('Local backend runtime entry not found (neither packaged server.cjs nor dev index.js).');
        this.setStatus({
          stage: 'failed',
          message: 'Local audio bridge runtime not found.',
          reason: 'Could not locate the Spotibai backend server bundle.',
          code: 'SPAWN_ERROR',
          lavalinkPort: effectivePort,
        });
        return;
      }

      const nodeDir = path.isAbsolute(backendRuntime.executable)
        ? path.dirname(backendRuntime.executable)
        : '';
      const mergedPath = nodeDir
        ? `${nodeDir}${path.delimiter}${process.env.PATH || process.env.Path || ''}`
        : process.env.PATH || process.env.Path || '';

      const effectiveBridgeToken = bridgeToken.trim() || envMap.BRIDGE_TOKEN?.trim() || '';
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...envMap,
        BRIDGE_HOST: '127.0.0.1',
        BRIDGE_TOKEN: effectiveBridgeToken,
        LAVALINK_HOST: lavalinkHost,
        LAVALINK_PORT: String(effectivePort),
        LAVALINK_PASSWORD: lavalinkPassword,
        DEFAULT_MUSIC_DIR: app.getPath('music'),
        DB_PATH: path.join(userDataDir, 'kaijin.db'),
        SPOTIBAI_CACHE_DIR: path.join(userDataDir, 'media-cache'),
        PATH: mergedPath,
        Path: mergedPath,
      };
      if (backendRuntime.useElectronAsNode) {
        childEnv.ELECTRON_RUN_AS_NODE = '1';
      }
      if (backendRuntime.extraNodePath) {
        childEnv.NODE_PATH = backendRuntime.extraNodePath;
      }

      this.writeLog(
        `Starting local backend via ${backendRuntime.executable}${backendRuntime.useElectronAsNode ? ' (ELECTRON_RUN_AS_NODE=1)' : ''} ${backendRuntime.entryScript}`,
      );
      const bChild = spawn(backendRuntime.executable, [backendRuntime.entryScript], {
        cwd: path.dirname(backendRuntime.entryScript),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.kaijinChild = bChild;
      if (bChild.pid && this.backendPidFile) {
        this.writePidFile(this.backendPidFile, bChild.pid, 'backend');
      }
      this.pipeChildLogs('backend', bChild);
      bChild.on('error', (err) => {
        this.writeLog(`[backend] Spawn error: ${err.message}`);
      });
      bChild.on('exit', (code, signal) => {
        this.writeLog(`[backend] Process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
        if (!this.isAborted(gen)) {
          childState.backendPrematureExit = { code, signal };
        }
      });
    } else {
      this.writeLog(`Reusing existing local backend at ${cleanBridgeUrl}; waiting for Lavalink link.`);
    }

    // STRICT SEQUENTIAL GATES 2 & 3:
    // Gate 2: Authenticated GET /v4/info returns 200 with version + non-empty sourceManagers
    // Gate 3: GET /api/health returns 200 with ok === true AND lavalinkConnected === true
    const maxAttempts = 35;
    let attempt = 0;
    let lavalinkVerified: LavalinkInfoCheckResult | null = preverifiedLavalink;
    let lastFailureReason: string | null = null;

    while (attempt < maxAttempts && !this.isAborted(gen)) {
      if (childState.lavalinkSpawnError) {
        this.setStatus({
          stage: 'failed',
          message: 'Failed to launch Lavalink.',
          reason: childState.lavalinkSpawnError,
          code: 'SPAWN_ERROR',
          attempt,
          maxAttempts,
          lavalinkPort: effectivePort,
        });
        return;
      }

      if (childState.lavalinkPrematureExit) {
        const llExit = childState.lavalinkPrematureExit;
        const exitDesc =
          llExit.code !== null
            ? `exit code ${llExit.code}`
            : `signal ${llExit.signal ?? 'unknown'}`;
        this.setStatus({
          stage: 'failed',
          message: 'Lavalink exited unexpectedly during startup.',
          reason: `Lavalink process terminated early (${exitDesc}). Expand View Logs for JVM details.`,
          code: 'SPAWN_ERROR',
          attempt,
          maxAttempts,
          lavalinkPort: effectivePort,
        });
        return;
      }

      if (childState.backendPrematureExit) {
        const bExit = childState.backendPrematureExit;
        const exitDesc =
          bExit.code !== null
            ? `exit code ${bExit.code}`
            : `signal ${bExit.signal ?? 'unknown'}`;
        this.setStatus({
          stage: 'failed',
          message: 'Local audio bridge exited during startup.',
          reason: `Local backend terminated early (${exitDesc}). Expand View Logs for details.`,
          code: 'SPAWN_ERROR',
          attempt,
          maxAttempts,
          lavalinkPort: effectivePort,
        });
        return;
      }

      attempt += 1;

      if (!lavalinkVerified) {
        this.setStatus({
          stage: attempt <= 4 ? 'connecting' : 'retrying',
          message:
            attempt <= 4
              ? 'Connecting to Lavalink audio engine…'
              : `Retrying Lavalink connection (${attempt}/${maxAttempts})…`,
          attempt,
          maxAttempts,
          lavalinkPort: effectivePort,
        });

        const infoRes = await verifyLavalinkInfo(lavalinkHost, effectivePort, lavalinkPassword, 2500);
        if (this.isAborted(gen)) return;

        if (infoRes.ok) {
          lavalinkVerified = infoRes;
          this.writeLog(
            `Gate 2 passed: Lavalink v${infoRes.version} verified with ${infoRes.sourceManagers.length} source manager(s): ${infoRes.sourceManagers.join(', ')}`,
          );
          this.setStatus({
            stage: 'verifying',
            message: 'Verifying audio engine…',
            attempt,
            maxAttempts,
            lavalinkPort: effectivePort,
            lavalinkVersion: infoRes.version,
            sourceManagersCount: infoRes.sourceManagers.length,
          });
        } else {
          lastFailureReason = infoRes.reason ?? 'Lavalink /v4/info check failed.';
        }
      }

      if (lavalinkVerified) {
        this.setStatus({
          stage: 'verifying',
          message: 'Verifying audio engine…',
          attempt,
          maxAttempts,
          lavalinkPort: effectivePort,
          lavalinkVersion: lavalinkVerified.version,
          sourceManagersCount: lavalinkVerified.sourceManagers.length,
        });

        const healthRes = await verifyBridgeHealth(healthUrl, 2500);
        if (this.isAborted(gen)) return;

        if (healthRes.ok && healthRes.lavalinkConnected) {
          if (!reusingExistingLavalink && childState.lavalinkPrematureExit) {
            continue;
          }
          this.writeLog(
            `Gate 3 passed: Backend /api/health confirmed ok=true & lavalinkConnected=true after ${attempt} attempt(s).`,
          );
          this.setStatus({
            stage: 'connected',
            message: 'Audio engine ready.',
            attempt,
            lavalinkPort: effectivePort,
            lavalinkVersion: lavalinkVerified.version,
            sourceManagersCount: lavalinkVerified.sourceManagers.length,
          });
          return;
        }
        lastFailureReason = healthRes.reason ?? 'Backend /api/health reported Lavalink disconnected.';
      }

      const backoffMs = Math.min(1800, 400 + attempt * 120);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }

    if (!this.isAborted(gen)) {
      this.writeLog(
        `Timed out waiting for strict Lavalink & backend readiness (${lastFailureReason ?? 'no details'}).`,
      );
      this.setStatus({
        stage: 'failed',
        message: 'Could not verify local audio engine.',
        reason:
          lastFailureReason ||
          `Lavalink did not pass readiness checks on 127.0.0.1:${effectivePort} after ${maxAttempts} attempts.`,
        code: 'TIMEOUT',
        attempt,
        maxAttempts,
        lavalinkPort: effectivePort,
      });
    }
  }

  async restart(bridgeUrl: string, bridgeToken = ''): Promise<BackendStartupStatus> {
    this.stop();
    this.writeLog('--- Restarting local audio engine ---');
    this.stopped = false;
    this.started = false;
    await this.ensureStarted(bridgeUrl, bridgeToken);
    return this.getStatus();
  }

  detach(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.runGeneration += 1;
    this.writeLog('Detaching from managed backend processes (keepBackendRunning enabled).');
    try {
      this.kaijinChild?.stdout?.removeAllListeners('data');
      this.kaijinChild?.stderr?.removeAllListeners('data');
      this.kaijinChild?.unref();
    } catch {
      // Ignore
    }
    try {
      this.lavalinkChild?.stdout?.removeAllListeners('data');
      this.lavalinkChild?.stderr?.removeAllListeners('data');
      this.lavalinkChild?.unref();
    } catch {
      // Ignore
    }
    this.kaijinChild = null;
    this.lavalinkChild = null;
    if (this.logStream) {
      this.logStream.end();
      this.logStream = null;
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.runGeneration += 1;
    this.writeLog('Stopping Spotibai managed backend and Lavalink processes...');
    killProcessTree(this.kaijinChild);
    this.kaijinChild = null;
    this.removePidFile(this.backendPidFile);

    killProcessTree(this.lavalinkChild);
    this.lavalinkChild = null;
    this.removePidFile(this.lavalinkPidFile);

    if (this.logStream) {
      this.logStream.end();
      this.logStream = null;
    }
  }
}
