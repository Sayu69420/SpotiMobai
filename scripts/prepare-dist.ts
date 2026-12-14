import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { YTDLP_PATH, verifyYtDlpBinary } from './setup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const RE_ZERO_DIR = path.join(REPO_ROOT, 'apps', 're-zero');
const LEGACY_DIST_BACKEND_DIR = path.join(RE_ZERO_DIR, 'dist-backend');
const DIST_VENDOR_DIR = path.join(RE_ZERO_DIR, 'dist-vendor');
const DIST_ELECTRON_DIR = path.join(RE_ZERO_DIR, 'dist-electron');

function ensureRequiredRuntimeFiles(): void {
  const verified = verifyYtDlpBinary(YTDLP_PATH);
  const sizeMb = (fs.statSync(YTDLP_PATH).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[prepare-dist] Verified pinned yt-dlp v${verified.version} (${sizeMb} MB, SHA-256 OK).`,
  );
}

function stageBetterSqlite3Vendor(): void {
  // Remove any legacy standalone dist-backend directory so stale artifacts are never left behind
  if (fs.existsSync(LEGACY_DIST_BACKEND_DIR)) {
    fs.rmSync(LEGACY_DIST_BACKEND_DIR, { recursive: true, force: true });
  }
  if (fs.existsSync(DIST_VENDOR_DIR)) {
    fs.rmSync(DIST_VENDOR_DIR, { recursive: true, force: true });
  }

  const srcRoot = path.join(REPO_ROOT, 'node_modules', 'better-sqlite3');
  // Stage under `dist-vendor/` -> packaged as `resources/vendor/better-sqlite3`
  // (avoids `node_modules/` stripping by electron-builder extraResources and skips non-Windows prebuilds / C sources)
  const destRoot = path.join(DIST_VENDOR_DIR, 'better-sqlite3');

  if (!fs.existsSync(srcRoot)) {
    throw new Error(`better-sqlite3 not found at ${srcRoot}`);
  }

  fs.mkdirSync(destRoot, { recursive: true });
  fs.copyFileSync(path.join(srcRoot, 'package.json'), path.join(destRoot, 'package.json'));
  fs.cpSync(path.join(srcRoot, 'lib'), path.join(destRoot, 'lib'), { recursive: true });

  let hasNativeAddon = false;

  const winPrebuildSrc = path.join(srcRoot, 'prebuilds', 'win32-x64.node');
  if (fs.existsSync(winPrebuildSrc)) {
    const destPrebuildsDir = path.join(destRoot, 'prebuilds');
    fs.mkdirSync(destPrebuildsDir, { recursive: true });
    fs.copyFileSync(winPrebuildSrc, path.join(destPrebuildsDir, 'win32-x64.node'));
    hasNativeAddon = true;
  }

  const buildReleaseSrc = path.join(srcRoot, 'build', 'Release');
  if (fs.existsSync(buildReleaseSrc)) {
    fs.cpSync(buildReleaseSrc, path.join(destRoot, 'build', 'Release'), { recursive: true });
    if (fs.existsSync(path.join(buildReleaseSrc, 'better_sqlite3.node'))) {
      hasNativeAddon = true;
    }
  }

  if (!hasNativeAddon) {
    throw new Error(
      `No Windows x64 N-API native addon found for better-sqlite3 under ${srcRoot} (expected prebuilds/win32-x64.node or build/Release/better_sqlite3.node).`,
    );
  }

  const addonPath = fs.existsSync(path.join(destRoot, 'prebuilds', 'win32-x64.node'))
    ? path.join(destRoot, 'prebuilds', 'win32-x64.node')
    : path.join(destRoot, 'build', 'Release', 'better_sqlite3.node');
  const sizeKb = (fs.statSync(addonPath).size / 1024).toFixed(1);
  console.log(
    `[prepare-dist] Staged minimal better-sqlite3 N-API vendor runtime -> ${destRoot} (addon ${sizeKb} KB).`,
  );
}

function ensureElectronSchemaSql(): void {
  const schemaSrc = path.join(REPO_ROOT, 'apps', 'kaijin', 'src', 'db', 'schema.sql');
  if (!fs.existsSync(schemaSrc)) {
    throw new Error(`SQLite schema.sql not found at ${schemaSrc}`);
  }
  if (fs.existsSync(DIST_ELECTRON_DIR)) {
    const schemaDest = path.join(DIST_ELECTRON_DIR, 'schema.sql');
    fs.copyFileSync(schemaSrc, schemaDest);
    console.log(`[prepare-dist] Verified SQLite schema.sql beside main.cjs -> ${schemaDest}`);
  }
}

function main(): void {
  ensureRequiredRuntimeFiles();
  stageBetterSqlite3Vendor();
  ensureElectronSchemaSql();
}

main();
