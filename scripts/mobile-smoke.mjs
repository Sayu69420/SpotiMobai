// Mobile-mode smoke test: loads the renderer in Edge with ?mobile=1 and exercises the
// in-WebView mobile engine, Vite dev audio proxy and core UI flows.
// Usage: node scripts/mobile-smoke.mjs [screenshotDir]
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
const shotDir = process.argv[2] || path.join(process.cwd(), '.mobile-shots');
fs.mkdirSync(shotDir, { recursive: true });
const baseUrl = process.env.MOBILE_TEST_URL || 'http://127.0.0.1:5173';

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=msEdgeSidebarV2'],
});
const context = await browser.newContext({
  viewport: { width: 412, height: 915 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
});
const page = await context.newPage();
const logs = [];
page.on('console', (msg) => {
  const text = `[${msg.type()}] ${msg.text()}`;
  logs.push(text);
  if (msg.type() === 'error' || msg.type() === 'warning') console.log('[console]', text.slice(0, 500));
});
page.on('pageerror', (err) => {
  const text = `[pageerror] ${err.stack || err.message}`;
  logs.push(text);
  console.log(text.slice(0, 1000));
});

const results = [];
const check = (name, ok, details = '') => {
  results.push({ name, ok, details });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${details ? ` — ${details}` : ''}`);
};
const shot = async (name) => {
  const file = path.join(shotDir, `${name}.png`);
  await page.screenshot({ path: file });
  console.log('screenshot:', file);
};

console.log('Opening', `${baseUrl}/?mobile=1`);
await page.goto(`${baseUrl}/?mobile=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
await page.waitForTimeout(4000);

const boot = await page.evaluate(async () => {
  const mobile = window.__reZeroMobile;
  if (!mobile) return { mobile: false };
  let health = null;
  let status = null;
  try {
    health = await mobile.engine.request({ method: 'GET', endpoint: '/api/health' });
    status = mobile.engine.audioSourceService.getStatus();
  } catch (err) {
    return { mobile: true, error: String(err) };
  }
  const rt = await window.reZero.audioSource.getRuntimeUrl();
  return {
    mobile: true,
    hasReZero: Boolean(window.reZero),
    mobileClass: document.documentElement.classList.contains('rz-mobile'),
    health,
    status,
    runtime: rt,
    hasTabBar: Boolean(document.querySelector('nav[aria-label="Main navigation"]')),
    bodyText: document.body.innerText.slice(0, 400),
  };
});
check('mobile runtime installed', boot.mobile === true);
check('window.reZero shim installed', boot.hasReZero === true);
check('rz-mobile class applied', boot.mobileClass === true);
check('bottom tab bar rendered', boot.hasTabBar === true);
check(
  'health endpoint ok',
  boot.health?.ok === true,
  JSON.stringify(boot.health?.audioEngine?.state ?? boot.health?.error ?? ''),
);
console.log('audio status:', JSON.stringify(boot.status));
console.log('runtime:', JSON.stringify(boot.runtime));
await shot('01-home');

// --- Search flow -----------------------------------------------------------
await page.getByRole('button', { name: 'Search', exact: true }).click();
await page.waitForTimeout(600);
const searchInput = page.getByPlaceholder(/Search songs, artists/);
await searchInput.fill('lofi hip hop');
await searchInput.press('Enter');
let searchOk = true;
try {
  await page.waitForSelector('.rz-track-row', { timeout: 45000 });
} catch {
  searchOk = false;
}
const trackRowCount = await page.locator('.rz-track-row').count();
check('search returned track rows', searchOk && trackRowCount > 0, `${trackRowCount} rows`);
await shot('02-search');

// --- Playback flow ---------------------------------------------------------
let playback = null;
if (trackRowCount > 0) {
  await page.locator('.rz-track-row').first().locator('button.relative.h-11.w-11').click();
  // Give the engine time to resolve the stream and start buffering/playing.
  await page.waitForTimeout(12000);
  const readState = () =>
    page.evaluate(() => {
      const eng = window.__reZeroMobile?.engine;
      if (!eng) return null;
      const p = eng.getPlayerState();
      return {
        status: p.status,
        playing: p.playing,
        paused: p.paused,
        buffering: p.buffering,
        title: p.currentTrack?.title ?? null,
        author: p.currentTrack?.author ?? null,
        positionMs: p.positionMs,
        durationMs: p.durationMs,
        error: p.error ?? null,
      };
    });
  const first = await readState();
  await page.waitForTimeout(5000);
  const second = await readState();
  playback = { first, second };
  const started = Boolean(
    second &&
      second.title &&
      (second.status === 'playing' || second.status === 'paused' || second.playing) &&
      (second.positionMs ?? 0) > (first?.positionMs ?? 0),
  );
  check(
    'track resolved & progressing',
    started,
    `status=${second?.status} pos=${first?.positionMs}->${second?.positionMs} title=${second?.title}`,
  );
  check('no playback error', !second?.error, second?.error ?? '');
  await shot('03-playing');
}

// --- Library & settings navigation ----------------------------------------
await page.getByRole('button', { name: 'Library', exact: true }).click();
await page.waitForTimeout(1200);
const libraryOk = await page.evaluate(() => Boolean(document.querySelector('.rz-library-root')));
check('library view renders', libraryOk);
await shot('04-library');

await page.getByRole('button', { name: 'Settings', exact: true }).click();
await page.waitForTimeout(1200);
const settings = await page.evaluate(() => {
  const root = document.querySelector('.rz-settings-root');
  const sidebarHidden = root
    ? getComputedStyle(root.querySelector('.rz-settings-sidebar')).display === 'none'
    : false;
  const mobileNav = Boolean(document.querySelector('.rz-settings-mobile-nav'));
  return { hasRoot: Boolean(root), sidebarHidden, mobileNav };
});
check('settings view renders', settings.hasRoot);
check('desktop settings sidebar hidden on mobile', settings.sidebarHidden);
check('mobile settings picker shown', settings.mobileNav);
await shot('05-settings');

// --- Queue sheet & Now Playing sheet --------------------------------------
if (playback?.second?.title) {
  await page.getByRole('button', { name: 'Open now playing', exact: true }).click();
  await page.waitForTimeout(900);
  const nowPlayingOk = await page.evaluate(() => Boolean(document.querySelector('.rz-np-root')));
  check('expanded now playing opens', nowPlayingOk);
  await shot('06-now-playing');
  await page.getByRole('button', { name: 'Minimize', exact: true }).click();
  await page.waitForTimeout(500);

  await page.getByRole('button', { name: 'Queue', exact: true }).click();
  await page.waitForTimeout(800);
  const queueOk = await page.evaluate(() =>
    Boolean(document.querySelector('.rz-queue-overlay .rz-queue-aside')),
  );
  check('queue sheet opens', queueOk);
  await shot('07-queue');
} else {
  check('expanded now playing opens', true, 'skipped (no track playing)');
  check('queue sheet opens', true, 'skipped (no track playing)');
}

fs.writeFileSync(path.join(shotDir, 'console.log'), logs.join('\n'), 'utf8');
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await browser.close();
process.exit(failed.length > 0 ? 1 : 0);
