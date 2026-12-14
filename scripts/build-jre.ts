import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
export const BUNDLED_JRE_DIR = path.join(REPO_ROOT, 'infra', 'lavalink', 'jre');

const ADOPTIUM_JDK21_API =
  'https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=x64&image_type=jdk&os=windows&vendor=eclipse';

/**
 * Minimal JDK 21 module set required by Spring Boot 3 + Lavalink v4 + LavaSrc / YouTube plugins.
 */
const JLINK_MODULES = [
  'java.base',
  'java.compiler',
  'java.desktop',
  'java.instrument',
  'java.logging',
  'java.management',
  'java.naming',
  'java.net.http',
  'java.prefs',
  'java.rmi',
  'java.scripting',
  'java.security.jgss',
  'java.security.sasl',
  'java.sql',
  'java.xml',
  'jdk.crypto.ec',
  'jdk.httpserver',
  'jdk.management',
  'jdk.unsupported',
  'jdk.zipfs',
].join(',');

function findJdk21Jlink(): string | null {
  const exe = process.platform === 'win32' ? 'jlink.exe' : 'jlink';

  const explicitJava = process.env.LAVALINK_JAVA_PATH?.trim();
  if (explicitJava) {
    const candidate = path.join(path.dirname(explicitJava), exe);
    if (fs.existsSync(candidate)) return candidate;
  }

  const javaHome = process.env.JAVA_HOME?.trim();
  if (javaHome) {
    const candidate = path.join(javaHome, 'bin', exe);
    if (fs.existsSync(candidate)) return candidate;
  }

  if (process.platform === 'win32') {
    const vendorRoots = [
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Zulu',
      'C:\\Program Files\\Amazon Corretto',
    ];
    for (const root of vendorRoots) {
      if (!fs.existsSync(root)) continue;
      try {
        const dirs = fs
          .readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^jdk-?21/i.test(d.name))
          .map((d) => d.name)
          .sort()
          .reverse();
        for (const dir of dirs) {
          const candidate = path.join(root, dir, 'bin', exe);
          if (fs.existsSync(candidate)) return candidate;
        }
      } catch {
        // Ignore unreadable vendor directories
      }
    }
  }

  const probe = spawnSync(exe, ['--version'], { stdio: 'ignore', windowsHide: true });
  return probe.status === 0 ? exe : null;
}

async function downloadTemporaryTemurinJdk21(): Promise<{ jlinkBin: string; tempRoot: string }> {
  console.log('[build-jre] No local JDK 21 found; fetching Eclipse Temurin JDK 21 from Adoptium...');
  const metaRes = await fetch(ADOPTIUM_JDK21_API, {
    headers: { 'User-Agent': 'spotibai-setup/1.0' },
  });
  if (!metaRes.ok) {
    throw new Error(`Adoptium API request failed (HTTP ${metaRes.status})`);
  }
  const assets = (await metaRes.json()) as Array<{
    binary?: { package?: { link?: string; checksum?: string; name?: string } };
  }>;
  const pkg = assets[0]?.binary?.package;
  if (!pkg?.link || !pkg.checksum) {
    throw new Error('Adoptium API did not return a valid JDK 21 Windows x64 package.');
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-jdk21-'));
  const zipPath = path.join(tempRoot, pkg.name || 'temurin-jdk21.zip');
  const extractDir = path.join(tempRoot, 'extracted');

  try {
    console.log(`[build-jre] Downloading ${pkg.name} ...`);
    const dlRes = await fetch(pkg.link, {
      redirect: 'follow',
      headers: { 'User-Agent': 'spotibai-setup/1.0' },
    });
    if (!dlRes.ok || !dlRes.body) {
      throw new Error(`JDK download failed (HTTP ${dlRes.status})`);
    }
    await pipeline(Readable.fromWeb(dlRes.body as never), fs.createWriteStream(zipPath));

    const actualHash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(zipPath))
      .digest('hex')
      .toLowerCase();
    if (actualHash !== pkg.checksum.toLowerCase()) {
      throw new Error(
        `Temurin JDK 21 SHA-256 verification failed! Expected ${pkg.checksum}, got ${actualHash}.`,
      );
    }
    console.log('[build-jre] Verified Temurin JDK 21 SHA-256 checksum. Extracting...');

    const expand = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    if (expand.status !== 0) {
      throw new Error(`Failed to extract JDK zip: ${expand.stderr || expand.stdout}`);
    }

    const dirs = fs
      .readdirSync(extractDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    for (const dir of dirs) {
      const candidate = path.join(extractDir, dir, 'bin', 'jlink.exe');
      if (fs.existsSync(candidate)) {
        return { jlinkBin: candidate, tempRoot };
      }
    }
    throw new Error('Extracted Temurin JDK archive did not contain bin/jlink.exe');
  } catch (err) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw err;
  }
}

export async function buildMinimalJre(options?: { force?: boolean }): Promise<string> {
  const javaExe = path.join(
    BUNDLED_JRE_DIR,
    'bin',
    process.platform === 'win32' ? 'java.exe' : 'java',
  );

  if (!options?.force && fs.existsSync(javaExe)) {
    const ver = spawnSync(javaExe, ['-version'], { encoding: 'utf8', windowsHide: true });
    if (ver.status === 0) {
      console.log(`[build-jre] Bundled JRE already exists at ${BUNDLED_JRE_DIR}`);
      return BUNDLED_JRE_DIR;
    }
  }

  let jlinkBin = findJdk21Jlink();
  let tempRoot: string | null = null;
  if (!jlinkBin) {
    const downloaded = await downloadTemporaryTemurinJdk21();
    jlinkBin = downloaded.jlinkBin;
    tempRoot = downloaded.tempRoot;
  }

  try {
    if (fs.existsSync(BUNDLED_JRE_DIR)) {
      fs.rmSync(BUNDLED_JRE_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(BUNDLED_JRE_DIR), { recursive: true });

    console.log(`[build-jre] Creating minimal JRE with ${jlinkBin}...`);
    const res = spawnSync(
      jlinkBin,
      [
        '--add-modules',
        JLINK_MODULES,
        '--strip-debug',
        '--no-man-pages',
        '--no-header-files',
        '--compress=zip-6',
        '--output',
        BUNDLED_JRE_DIR,
      ],
      { encoding: 'utf8', windowsHide: true },
    );

    if (res.status !== 0) {
      throw new Error(
        `jlink failed (exit ${res.status}): ${(res.stderr || res.stdout || '').trim()}`,
      );
    }

    const verify = spawnSync(javaExe, ['-version'], { encoding: 'utf8', windowsHide: true });
    if (verify.status !== 0) {
      throw new Error(`Bundled JRE verification failed: ${(verify.stderr || '').trim()}`);
    }

    console.log(`[build-jre] Minimal JRE ready at ${BUNDLED_JRE_DIR}`);
    console.log(`[build-jre] ${(verify.stderr || verify.stdout || '').split(/\r?\n/)[0]}`);
    return BUNDLED_JRE_DIR;
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

const isDirect =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();

if (isDirect) {
  buildMinimalJre({ force: process.argv.includes('--force') }).catch((err) => {
    console.error('[build-jre] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
