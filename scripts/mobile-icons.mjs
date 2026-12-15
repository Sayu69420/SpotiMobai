// Generates Android launcher icons (legacy square/round + adaptive foreground) from the
// Spotibai brand mark using Edge + Playwright. Usage: node scripts/mobile-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const executablePath = EDGE_PATHS.find((p) => fs.existsSync(p));
if (!executablePath) {
  console.error('Microsoft Edge not found');
  process.exit(1);
}

const repoRoot = process.cwd();
const logoPath = path.join(repoRoot, 'apps', 're-zero', 'src', 'assets', 'spotibai-logo.png');
const resRoot = path.join(repoRoot, 'apps', 'droid', 'android', 'app', 'src', 'main', 'res');
const logoDataUrl = `data:image/png;base64,${fs.readFileSync(logoPath).toString('base64')}`;
const BRAND_BG = '#101012';

const densities = [
  { name: 'mdpi', legacy: 48, foreground: 108 },
  { name: 'hdpi', legacy: 72, foreground: 162 },
  { name: 'xhdpi', legacy: 96, foreground: 216 },
  { name: 'xxhdpi', legacy: 144, foreground: 324 },
  { name: 'xxxhdpi', legacy: 192, foreground: 432 },
];

const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ deviceScaleFactor: 1 });

async function render({ size, circular = false, transparent = false, logoScale = 0.62 }) {
  const radius = circular ? '50%' : '22%';
  const background = transparent ? 'transparent' : BRAND_BG;
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<html><body style="margin:0;padding:0;background:${transparent ? 'transparent' : background}">
      <div style="width:${size}px;height:${size}px;border-radius:${radius};overflow:hidden;background:${background};display:flex;align-items:center;justify-content:center">
        <img src="${logoDataUrl}" style="width:${Math.round(size * logoScale)}px;height:${Math.round(size * logoScale)}px;object-fit:contain" />
      </div>
    </body></html>`,
  );
  const shot = await page.screenshot({ omitBackground: transparent });
  return shot;
}

for (const d of densities) {
  const dir = path.join(resRoot, `mipmap-${d.name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ic_launcher.png'), await render({ size: d.legacy }));
  fs.writeFileSync(
    path.join(dir, 'ic_launcher_round.png'),
    await render({ size: d.legacy, circular: true }),
  );
  fs.writeFileSync(
    path.join(dir, 'ic_launcher_foreground.png'),
    await render({ size: d.foreground, transparent: true, logoScale: 0.46 }),
  );
  console.log(`icons written for ${d.name}`);
}

// Splash screens (portrait + landscape at every density), matching the stock filenames.
const splashTargets = [
  ['drawable', 480, 320],
  ['drawable-land-hdpi', 800, 480],
  ['drawable-land-mdpi', 480, 320],
  ['drawable-land-xhdpi', 1280, 720],
  ['drawable-land-xxhdpi', 1600, 960],
  ['drawable-land-xxxhdpi', 1920, 1280],
  ['drawable-port-hdpi', 480, 800],
  ['drawable-port-mdpi', 320, 480],
  ['drawable-port-xhdpi', 720, 1280],
  ['drawable-port-xxhdpi', 960, 1600],
  ['drawable-port-xxxhdpi', 1280, 1920],
];

for (const [dirName, width, height] of splashTargets) {
  const dir = path.join(resRoot, dirName);
  if (!fs.existsSync(dir)) continue;
  const logoSize = Math.round(Math.min(width, height) * 0.32);
  await page.setViewportSize({ width, height });
  await page.setContent(
    `<html><body style="margin:0;padding:0;background:${BRAND_BG};width:${width}px;height:${height}px;display:flex;align-items:center;justify-content:center">
      <img src="${logoDataUrl}" style="width:${logoSize}px;height:${logoSize}px;object-fit:contain" />
    </body></html>`,
  );
  fs.writeFileSync(path.join(dir, 'splash.png'), await page.screenshot());
  console.log(`splash written for ${dirName}`);
}

await browser.close();
