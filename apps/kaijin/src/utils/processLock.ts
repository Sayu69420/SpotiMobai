import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './logger.js';

const log = createLogger('process-lock');

const activeLocks = new Set<string>();
let exitHookRegistered = false;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists but belongs to another user/elevation level
    return code === 'EPERM';
  }
}

function registerExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const lockPath of [...activeLocks]) {
      releaseProcessLock(lockPath);
    }
  });
}

/**
 * Acquires a PID-based single-instance lockfile.
 * If another live process holds the lock, throws a clear error so two backend
 * instances never contend on the same SQLite database or bridge port.
 * Stale lockfiles (from crashed/exited processes) are overwritten cleanly.
 */
export function acquireProcessLock(lockPath: string): void {
  const resolved = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  if (fs.existsSync(resolved)) {
    try {
      const raw = fs.readFileSync(resolved, 'utf8').trim();
      const existingPid = Number(raw);
      if (
        Number.isInteger(existingPid) &&
        existingPid > 0 &&
        existingPid !== process.pid &&
        isPidAlive(existingPid)
      ) {
        throw new Error(
          `Another Kaijin instance is already running (PID ${existingPid}, lockfile: ${resolved}). Stop it before starting a new instance.`,
        );
      }
      if (existingPid && existingPid !== process.pid) {
        log.warn(`Removing stale Kaijin lockfile for exited PID ${existingPid} (${resolved})`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('Another Kaijin instance is already running')) {
        throw err;
      }
      // Unreadable or malformed lockfile — overwrite cleanly
    }
  }

  fs.writeFileSync(resolved, `${process.pid}\n`, 'utf8');
  activeLocks.add(resolved);
  registerExitCleanup();
}

/**
 * Releases the PID lockfile if it is still owned by the current process.
 */
export function releaseProcessLock(lockPath?: string): void {
  const targets = lockPath ? [path.resolve(lockPath)] : [...activeLocks];
  for (const resolved of targets) {
    activeLocks.delete(resolved);
    try {
      if (!fs.existsSync(resolved)) continue;
      const raw = fs.readFileSync(resolved, 'utf8').trim();
      const ownerPid = Number(raw);
      if (!ownerPid || ownerPid === process.pid) {
        fs.unlinkSync(resolved);
      }
    } catch {
      // Ignore cleanup errors (e.g. ENOENT or race on exit)
    }
  }
}
