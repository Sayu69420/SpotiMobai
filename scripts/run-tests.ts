import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function collectTestFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => path.join(dir, name));
}

const files = [
  ...collectTestFiles(path.join(REPO_ROOT, 'apps', 'kaijin', 'tests')),
  ...collectTestFiles(path.join(REPO_ROOT, 'apps', 're-zero', 'tests')),
];

if (files.length === 0) {
  console.error('[test] No *.test.ts files found.');
  process.exit(1);
}

const res = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
});

process.exit(res.status ?? 1);
