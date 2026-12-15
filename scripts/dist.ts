import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_OUT_DIR = path.join(REPO_ROOT, 'dist');

function runCmd(cmd: string, args: string[], cwd = REPO_ROOT, env = process.env): void {
  const res =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', cmd, ...args], {
          cwd,
          env,
          stdio: 'inherit',
        })
      : spawnSync(cmd, args, { cwd, env, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Command failed (${cmd} ${args.join(' ')}): exit ${res.status ?? 1}`);
  }
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main(): void {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';

  console.log('\n=== SpotiMobai Windows Release Build (NSIS Installer + Portable) ===\n');

  // 1. Build all workspaces (shared, kaijin, re-zero renderer + in-process electron main)
  runCmd(npmBin, ['run', 'build']);

  // 2. Verify pinned yt-dlp.exe SHA-256 & stage minimal better-sqlite3 N-API vendor runtime
  runCmd(npxBin, ['tsx', 'scripts/prepare-dist.ts']);

  // 3. Configure optional code signing from environment variables (never committed)
  const buildEnv: NodeJS.ProcessEnv = { ...process.env };
  const hasCert = Boolean(
    (buildEnv.CSC_LINK || buildEnv.WIN_CSC_LINK) &&
      (buildEnv.CSC_KEY_PASSWORD || buildEnv.WIN_CSC_KEY_PASSWORD),
  );
  if (hasCert) {
    console.log('[dist] Code signing certificate detected via environment variables.');
  } else {
    // Skip signing cleanly when no certificate is provided
    buildEnv.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    console.log(
      '[dist] No code signing certificate provided — building unsigned signing-ready artifacts.',
    );
  }

  // 4. Package Windows NSIS installer + Portable .exe via electron-builder
  runCmd(
    npmBin,
    ['--workspace=@kaijin-re-zero/re-zero', 'run', 'dist:win', '--', '-c.electronVersion=45.6.1'],
    REPO_ROOT,
    buildEnv,
  );

  // 5. Generate SHA256SUMS.txt for all produced .exe artifacts
  if (fs.existsSync(DIST_OUT_DIR)) {
    const exes = fs
      .readdirSync(DIST_OUT_DIR)
      .filter((name) => name.startsWith('SpotiMobai-') && name.toLowerCase().endsWith('.exe'))
      .sort();

    if (exes.length > 0) {
      const lines = exes.map((name) => {
        const full = path.join(DIST_OUT_DIR, name);
        return `${sha256File(full)}  ${name}`;
      });
      const sumsPath = path.join(DIST_OUT_DIR, 'SHA256SUMS.txt');
      fs.writeFileSync(sumsPath, `${lines.join('\n')}\n`, 'utf8');
      console.log(`\n[dist] Wrote ${sumsPath}:`);
      for (const name of exes) {
        const full = path.join(DIST_OUT_DIR, name);
        const sizeMb = (fs.statSync(full).size / (1024 * 1024)).toFixed(2);
        const sumLine = lines.find((line) => line.endsWith(`  ${name}`)) ?? name;
        console.log(`  ${sumLine} (${sizeMb} MB)`);
      }
    }
  }

  console.log('\n[dist] Windows release build complete.\n');
}

main();
