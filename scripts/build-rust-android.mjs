#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const crateDir = path.join(repoRoot, 'apps', 'droid', 'rust', 'spotimobai-core');
const jniLibsDir = path.join(repoRoot, 'apps', 'droid', 'android', 'app', 'src', 'main', 'jniLibs');

const ABIS = ['arm64-v8a', 'armeabi-v7a', 'x86_64'];

function resolveAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Android', 'Sdk')
      : path.join(os.homedir(), 'Android', 'Sdk'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

function resolveAndroidNdk(sdkDir) {
  if (process.env.ANDROID_NDK_HOME && fs.existsSync(process.env.ANDROID_NDK_HOME)) {
    return process.env.ANDROID_NDK_HOME;
  }
  if (!sdkDir) return null;
  const ndkRoot = path.join(sdkDir, 'ndk');
  if (!fs.existsSync(ndkRoot)) return null;
  const versions = fs
    .readdirSync(ndkRoot)
    .filter((entry) => fs.statSync(path.join(ndkRoot, entry)).isDirectory())
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return versions.length > 0 ? path.join(ndkRoot, versions[0]) : null;
}

const sdkDir = resolveAndroidSdk();
const ndkDir = resolveAndroidNdk(sdkDir);
if (!ndkDir) {
  console.error('ERROR: Could not locate Android NDK. Set ANDROID_NDK_HOME or install NDK via sdkmanager.');
  process.exit(1);
}

const cargoBinDir = path.join(os.homedir(), '.cargo', 'bin');
const env = {
  ...process.env,
  ANDROID_HOME: sdkDir || process.env.ANDROID_HOME || '',
  ANDROID_NDK_HOME: ndkDir,
  PATH: `${cargoBinDir}${path.delimiter}${process.env.PATH || ''}`,
};

const cargoExe = process.platform === 'win32' && fs.existsSync(path.join(cargoBinDir, 'cargo.exe'))
  ? path.join(cargoBinDir, 'cargo.exe')
  : 'cargo';

const args = [
  'ndk',
  ...ABIS.flatMap((abi) => ['-t', abi]),
  '--platform',
  '26',
  '-o',
  jniLibsDir,
  'build',
  '--release',
];

console.log(`[build-rust-android] Using NDK: ${ndkDir}`);
console.log(`[build-rust-android] Running in ${crateDir}: ${cargoExe} ${args.join(' ')}`);

const res = spawnSync(cargoExe, args, {
  cwd: crateDir,
  env,
  stdio: 'inherit',
});

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

console.log('\n[build-rust-android] Verified native libraries:');
for (const abi of ABIS) {
  const soPath = path.join(jniLibsDir, abi, 'libspotimobai_core.so');
  if (!fs.existsSync(soPath)) {
    console.error(`ERROR: Missing expected library ${soPath}`);
    process.exit(1);
  }
  const sizeKb = (fs.statSync(soPath).size / 1024).toFixed(1);
  console.log(`  - ${abi}/libspotimobai_core.so (${sizeKb} KB)`);
}
