import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

interface Finding {
  file: string;
  line: number;
  rule: string;
  excerpt: string;
}

const RULES: Array<{ name: string; regex: RegExp; skipFiles?: RegExp }> = [
  {
    name: 'Discord Bot Token',
    regex: /\b[MN][A-Za-z\d]{23,28}\.[\w-]{6}\.[\w-]{27,40}\b/,
  },
  {
    name: 'Private Key Block',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  },
  {
    name: 'Hardcoded Bridge or Spotify Hex Secret',
    regex: /(?:BRIDGE_TOKEN|SPOTIFY_CLIENT_SECRET|LAVALINK_PASSWORD)\s*=\s*[a-fA-F0-9]{24,}/,
  },
  {
    name: 'AWS Access Key',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    name: 'GitHub PAT',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/,
  },
  {
    name: 'Hardcoded Personal Windows User Path',
    regex: /C:\\\\?Users\\\\?[A-Za-z0-9._-]+\\\\/i,
    skipFiles: /^(?:PROGRESS\.md|docs\/.*|apps\/re-zero\/tests\/appPaths\.test\.ts)$/,
  },
  {
    name: 'Discord Reference in Source/Config',
    regex: /\bdiscord\b/i,
    skipFiles: /^(?:PROGRESS\.md|CHANGELOG\.md|README\.md|THIRD_PARTY_NOTICES\.md|scripts\/secret-scan\.ts|docs\/)/,
  },
  {
    name: 'Removed Lavalink / jlink Runtime Reference',
    regex: /\b(?:lavalink|jlink)\b|application\.yml/i,
    skipFiles: /^(?:PROGRESS\.md|CHANGELOG\.md|docs\/.*|scripts\/secret-scan\.ts|scripts\/bench\.ts)$/,
  },
];

function getTrackedFiles(): string[] {
  const res = spawnSync('git', ['ls-files'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git ls-files failed: ${res.stderr}`);
  }
  return res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isBinaryExt(file: string): boolean {
  return /\.(png|jpg|jpeg|ico|webp|gif|woff2?|ttf|eot|jar|exe|node|db|zip|pdf)$/i.test(file);
}

function main(): void {
  const files = getTrackedFiles();
  const findings: Finding[] = [];

  for (const relFile of files) {
    if (relFile === '.env' || relFile.endsWith('/.env')) {
      findings.push({
        file: relFile,
        line: 0,
        rule: 'Tracked .env File',
        excerpt: '.env must never be tracked in Git',
      });
      continue;
    }
    if (isBinaryExt(relFile)) continue;

    const fullPath = path.join(REPO_ROOT, relFile);
    if (!fs.existsSync(fullPath)) continue;

    const content = fs.readFileSync(fullPath, 'utf8');
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i];
      for (const rule of RULES) {
        if (rule.skipFiles && rule.skipFiles.test(relFile)) continue;
        if (rule.regex.test(lineText)) {
          findings.push({
            file: relFile,
            line: i + 1,
            rule: rule.name,
            excerpt: lineText.trim().slice(0, 120),
          });
        }
      }
    }
  }

  console.log(`\n=== Spotibai Secret & Hygiene Scan ===`);
  console.log(`Scanned ${files.length} tracked files.`);

  if (findings.length === 0) {
    console.log('Result: CLEAN (0 findings).\n');
    return;
  }

  console.error(`Result: ${findings.length} finding(s) detected:\n`);
  for (const f of findings) {
    console.error(`  [${f.rule}] ${f.file}:${f.line} -> ${f.excerpt}`);
  }
  process.exit(1);
}

main();
