import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_BACKEND_DIR = path.join(REPO_ROOT, 'apps', 're-zero', 'dist-backend');

function ensureRequiredRuntimeFiles(): void {
  const required = [
    path.join(REPO_ROOT, 'infra', 'lavalink', '.bin', 'Lavalink.jar'),
    path.join(REPO_ROOT, 'infra', 'lavalink', 'application.yml'),
    path.join(
      REPO_ROOT,
      'infra',
      'lavalink',
      'jre',
      'bin',
      process.platform === 'win32' ? 'java.exe' : 'java',
    ),
  ];

  const missing = required.filter((p) => !fs.existsSync(p));
  if (missing.length > 0) {
    throw new Error(
      `Missing bundled runtime files required for packaging:\n${missing.map((m) => `  - ${m}`).join('\n')}\nRun \`npm run setup\` first.`,
    );
  }
}

function copyBetterSqlite3Runtime(): void {
  const srcRoot = path.join(REPO_ROOT, 'node_modules', 'better-sqlite3');
  // Use `vendor/` instead of `node_modules/` so electron-builder extraResources never strips it
  const destRoot = path.join(DIST_BACKEND_DIR, 'vendor', 'better-sqlite3');

  if (!fs.existsSync(srcRoot)) {
    throw new Error(`better-sqlite3 not found at ${srcRoot}`);
  }

  fs.mkdirSync(destRoot, { recursive: true });
  fs.copyFileSync(path.join(srcRoot, 'package.json'), path.join(destRoot, 'package.json'));
  fs.cpSync(path.join(srcRoot, 'lib'), path.join(destRoot, 'lib'), { recursive: true });

  const prebuildsSrc = path.join(srcRoot, 'prebuilds');
  if (fs.existsSync(prebuildsSrc)) {
    fs.cpSync(prebuildsSrc, path.join(destRoot, 'prebuilds'), { recursive: true });
  }
  const buildReleaseSrc = path.join(srcRoot, 'build', 'Release');
  if (fs.existsSync(buildReleaseSrc)) {
    fs.cpSync(buildReleaseSrc, path.join(destRoot, 'build', 'Release'), { recursive: true });
  }
}

function bundleBackendServer(): void {
  if (fs.existsSync(DIST_BACKEND_DIR)) {
    fs.rmSync(DIST_BACKEND_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(DIST_BACKEND_DIR, { recursive: true });

  const entry = path.join(REPO_ROOT, 'apps', 'kaijin', 'src', 'index.ts');
  const outFile = path.join(DIST_BACKEND_DIR, 'server.cjs');

  console.log(`[prepare-dist] Bundling self-contained backend -> ${outFile}`);
  const esbuildArgs = [
    entry,
    '--bundle',
    '--platform=node',
    '--target=node22',
    '--format=cjs',
    '--external:better-sqlite3',
    `--outfile=${outFile}`,
  ];

  const res =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'npx.cmd', 'esbuild', ...esbuildArgs], {
          cwd: REPO_ROOT,
          stdio: 'inherit',
        })
      : spawnSync('npx', ['esbuild', ...esbuildArgs], {
          cwd: REPO_ROOT,
          stdio: 'inherit',
        });

  if (res.status !== 0) {
    throw new Error(`esbuild backend bundle failed (exit ${res.status ?? 1})`);
  }

  // Copy SQLite schema.sql beside server.cjs
  const schemaSrc = path.join(REPO_ROOT, 'apps', 'kaijin', 'src', 'db', 'schema.sql');
  fs.copyFileSync(schemaSrc, path.join(DIST_BACKEND_DIR, 'schema.sql'));

  // Copy better-sqlite3 N-API runtime
  copyBetterSqlite3Runtime();

  const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
  console.log(`[prepare-dist] Backend bundle ready (${sizeKb} KB + better-sqlite3 N-API runtime).`);
}

function main(): void {
  ensureRequiredRuntimeFiles();
  bundleBackendServer();
}

main();
