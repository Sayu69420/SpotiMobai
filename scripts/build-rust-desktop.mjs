import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const TAURI_DIR = path.join(REPO_ROOT, 'apps', 'desktop-tauri');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const VERSION = JSON.parse(
  fs.readFileSync(path.join(TAURI_DIR, 'tauri.conf.json'), 'utf8'),
).version;

function runCmd(cmd, args, cwd = REPO_ROOT) {
  const res =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', cmd, ...args], {
          cwd,
          stdio: 'inherit',
          env: process.env,
        })
      : spawnSync(cmd, args, { cwd, stdio: 'inherit', env: process.env });
  if (res.status !== 0) {
    throw new Error(`Command failed (${cmd} ${args.join(' ')}): exit ${res.status ?? 1}`);
  }
}

console.log(`\n=== SpotiMobai Pure Rust + Tauri v2 Windows Build (v${VERSION}) ===\n`);

// 1. Build shared & renderer web assets embedded into Tauri binary
runCmd('npm', ['run', 'build:shared'], REPO_ROOT);
runCmd('npm', ['--workspace=@kaijin-re-zero/re-zero', 'run', 'build:renderer'], REPO_ROOT);

// 2. Build Pure Rust Tauri v2 binary + NSIS installer
runCmd('npx', ['--yes', '@tauri-apps/cli@2', 'build', '--bundles', 'nsis'], TAURI_DIR);

// 3. Copy Portable .exe and Setup .exe to dist/
fs.mkdirSync(DIST_DIR, { recursive: true });
const portableSrc = path.join(TAURI_DIR, 'target', 'release', 'spotibai.exe');
const portableDst = path.join(DIST_DIR, `Spotibai-Portable-${VERSION}.exe`);
if (!fs.existsSync(portableSrc)) {
  throw new Error(`Missing built Rust portable binary: ${portableSrc}`);
}
fs.copyFileSync(portableSrc, portableDst);

const nsisDir = path.join(TAURI_DIR, 'target', 'release', 'bundle', 'nsis');
const nsisFiles = fs.existsSync(nsisDir)
  ? fs.readdirSync(nsisDir).filter((f) => f.toLowerCase().endsWith('-setup.exe'))
  : [];
if (nsisFiles.length === 0) {
  throw new Error(`No NSIS installer found under ${nsisDir}`);
}
const setupSrc = path.join(nsisDir, nsisFiles[0]);
const setupDst = path.join(DIST_DIR, `Spotibai-Setup-${VERSION}-x64.exe`);
fs.copyFileSync(setupSrc, setupDst);

console.log(`\n[build-rust-desktop] Ready:`);
console.log(
  `  - ${portableDst} (${(fs.statSync(portableDst).size / (1024 * 1024)).toFixed(2)} MB)`,
);
console.log(
  `  - ${setupDst} (${(fs.statSync(setupDst).size / (1024 * 1024)).toFixed(2)} MB)\n`,
);
