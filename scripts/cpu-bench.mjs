#!/usr/bin/env node
/**
 * Spotibai CPU benchmark (production build only).
 *
 * Drives the packaged Electron app with Playwright and samples
 * app.getAppMetrics() every second. Reports average, p95 and peak CPU per
 * process type (main, renderer, GPU, utility, other) and total, per scenario.
 *
 * Usage:
 *   npm run cpu-bench                      # all scenarios, 60 s each
 *   npm run cpu-bench -- --duration 20     # shorter run
 *   npm run cpu-bench -- --exe "dist/win-unpacked/SpotiMobai.exe"
 *   npm run cpu-bench -- --scenarios 1,3,4
 *
 * Build the packaged app first with `npm run dist` (or `npm run build` and
 * electron-builder for win-unpacked). Dev mode numbers are not valid.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { _electron as electron } from 'playwright-core';

const SCENARIOS = [
  { id: 1, name: 'Visible, paused, idle (Home)' },
  { id: 2, name: 'Minimized, paused' },
  { id: 3, name: 'Playing, visible (water wave active)' },
  { id: 4, name: 'Playing, minimized / hidden to tray' },
  { id: 5, name: 'Playing with EQ / Speed panel open' },
  { id: 6, name: 'Playing, Mini Player only' },
  { id: 7, name: 'Scrolling a long list' },
  { id: 8, name: 'Quick Jump typing (all sources)' },
  { id: 9, name: 'Seeking (drag 20x, 30 clicks, 10 s key hold)' },
  { id: 10, name: 'Resize / move / section switching' },
];

function parseArgs(argv) {
  const args = { duration: 60, exe: null, scenarios: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === '--duration' && next) {
      args.duration = Math.max(5, Number(next) || 60);
      i += 1;
    } else if (a === '--exe' && next) {
      args.exe = next;
      i += 1;
    } else if (a === '--scenarios' && next) {
      args.scenarios = next
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isFinite(n));
      i += 1;
    } else if (a === '--out' && next) {
      args.out = next;
      i += 1;
    }
  }
  return args;
}

function findPackagedExe(explicit) {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`Executable not found: ${explicit}`);
    return path.resolve(explicit);
  }
  const candidates = [
    path.resolve('dist/win-unpacked/SpotiMobai.exe'),
    path.resolve('dist/win-unpacked/Spotibai.exe'),
    path.resolve('dist/win-unpacked/spotibai.exe'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) return found;
  const distDir = path.resolve('dist');
  if (fs.existsSync(distDir)) {
    const portable = fs
      .readdirSync(distDir)
      .find((f) => /^SpotiMobai-Portable-.*\.exe$/i.test(f) || /^SpotiMobai-.*-x64\.exe$/i.test(f));
    if (portable) return path.join(distDir, portable);
  }
  throw new Error(
    'No packaged app found. Run `npm run dist` first or pass --exe <path to unpacked SpotiMobai.exe>. ' +
      'Dev mode (node_modules/electron) is not a valid benchmark target.',
  );
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

const round = (n) => Math.round(n * 100) / 100;

function summarize(samples) {
  const types = new Map();
  const totalAvg = samples.length > 0 ? samples.reduce((s, x) => s + x.total, 0) / samples.length : 0;
  const totals = samples.map((s) => s.total);
  for (const sample of samples) {
    for (const [type, value] of Object.entries(sample.byType)) {
      if (!types.has(type)) types.set(type, []);
      types.get(type).push(value);
    }
  }
  const byType = {};
  for (const [type, values] of types) {
    byType[type] = {
      avg: round(values.reduce((s, v) => s + v, 0) / values.length),
      p95: round(percentile(values, 95)),
      peak: round(Math.max(...values)),
    };
  }
  return {
    samples: samples.length,
    avgTotal: round(totalAvg),
    p95Total: round(percentile(totals, 95)),
    peakTotal: round(totals.length > 0 ? Math.max(...totals) : 0),
    byType,
  };
}

async function sampleOnce(electronApp) {
  const metrics = await electronApp.evaluate(({ app }) => app.getAppMetrics());
  const byType = {};
  let total = 0;
  for (const metric of metrics) {
    // percentCPUUsage is relative to one core (can exceed 100 on multi-threaded work).
    const cpu = Number(metric.cpu?.percentCPUUsage ?? 0);
    const type = metric.type || 'other';
    byType[type] = (byType[type] || 0) + cpu;
    total += cpu;
  }
  for (const key of Object.keys(byType)) byType[key] = round(byType[key]);
  return { total: round(total), byType };
}

async function runFor(electronApp, durationSec, eachSecond) {
  const samples = [];
  const started = Date.now();
  for (let tick = 0; tick < durationSec; tick += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const sample = await sampleOnce(electronApp);
    samples.push(sample);
    if (eachSecond) await eachSecond(tick, sample);
  }
  return { samples, elapsedSec: (Date.now() - started) / 1000 };
}

async function withMainWindow(electronApp, fn) {
  return electronApp.evaluate(async ({ BrowserWindow }, action) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.getTitle() !== '');
    if (!win) return null;
    if (action === 'minimize') win.minimize();
    else if (action === 'restore') {
      if (win.isMinimized()) win.restore();
      win.show();
    } else if (action === 'focus') win.focus();
    else if (action === 'size') {
      const b = win.getBounds();
      win.setBounds({ ...b, width: Math.max(900, b.width - 120), height: Math.max(640, b.height - 80) });
      setTimeout(() => {
        if (!win.isDestroyed()) win.setBounds(b);
      }, 1500);
    }
    return win.getBounds();
  }, fn);
}

async function pageHelpers(page) {
  const getPage = async () => {
    const pages = page.context().pages();
    return pages.find((p) => !p.url().includes('mode=mini') && !p.url().includes('mode=splash')) ?? pages[0];
  };

  const ensurePaused = async () => {
    const p = await getPage();
    const pauseBtn = p.locator('[aria-label="Pause"]').first();
    if ((await pauseBtn.count()) > 0) {
      await pauseBtn.click({ timeout: 1500 }).catch(() => undefined);
      await p.waitForTimeout(400);
    }
  };

  const ensurePlaying = async () => {
    const p = await getPage();
    const pauseBtn = p.locator('[aria-label="Pause"]').first();
    if ((await pauseBtn.count()) > 0) return true;
    const playBtn = p.locator('[aria-label="Play"]').first();
    if ((await playBtn.count()) > 0) {
      await playBtn.click({ timeout: 1500 }).catch(() => undefined);
      await p.waitForTimeout(1200);
      return (await p.locator('[aria-label="Pause"]').count()) > 0;
    }
    return false;
  };

  const gotoHome = async () => {
    const p = await getPage();
    const home = p.locator('[aria-label="Home"]').first();
    if ((await home.count()) > 0) await home.click({ timeout: 1500 }).catch(() => undefined);
    await p.waitForTimeout(500);
  };

  return { getPage, ensurePaused, ensurePlaying, gotoHome };
}

async function runScenario(electronApp, scenario, durationSec, notes) {
  const helpers = await pageHelpers(await electronApp.firstWindow());
  const extra = { longTasks: 0, notes: [] };

  // Reset window state before each scenario.
  await withMainWindow(electronApp, 'restore').catch(() => undefined);
  await electronApp.evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed() && w.getTitle() !== '' && w.isMinimized()) w.restore();
    }
  });

  const page = await helpers.getPage();
  await page
    .evaluate(() => {
      window.__cpuBench = { longTasks: 0, seekRequests: 0 };
      try {
        if (window.__cpuBenchObserver) window.__cpuBenchObserver.disconnect();
        window.__cpuBenchObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration > 50) window.__cpuBench.longTasks += 1;
          }
        });
        window.__cpuBenchObserver.observe({ entryTypes: ['longtask'] });
        if (window.__cpuBenchResObserver) window.__cpuBenchResObserver.disconnect();
        window.__cpuBenchResObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.name.includes('/api/audio/stream')) window.__cpuBench.seekRequests += 1;
          }
        });
        window.__cpuBenchResObserver.observe({ entryTypes: ['resource'] });
      } catch {
        // longtask/resource observer not supported
      }
    })
    .catch(() => undefined);

  let setup = async () => {};
  let during = null;

  switch (scenario.id) {
    case 1:
      setup = async () => {
        await helpers.gotoHome();
        await helpers.ensurePaused();
      };
      break;
    case 2:
      setup = async () => {
        await helpers.gotoHome();
        await helpers.ensurePaused();
        await withMainWindow(electronApp, 'minimize');
      };
      break;
    case 3:
      setup = async () => {
        await helpers.gotoHome();
        const playing = await helpers.ensurePlaying();
        if (!playing) notes.push('scenario 3: no track was playing; start a track first for valid numbers');
      };
      break;
    case 4:
      setup = async () => {
        await helpers.gotoHome();
        await helpers.ensurePlaying();
        await withMainWindow(electronApp, 'minimize');
      };
      break;
    case 5:
      setup = async () => {
        await helpers.ensurePlaying();
        const p = await helpers.getPage();
        const eqBtn = p.locator('[aria-label="Equalizer and audio filters"]').first();
        if ((await eqBtn.count()) > 0) await eqBtn.click({ timeout: 1500 }).catch(() => undefined);
        else notes.push('scenario 5: EQ button not found');
      };
      break;
    case 6:
      setup = async () => {
        await helpers.ensurePlaying();
        await electronApp
          .evaluate(({ BrowserWindow }) => {
            const win = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'SpotiMobai');
            if (win && !win.isDestroyed()) win.hide();
          })
          .catch(() => undefined);
        await helpers
          .getPage()
          .then((p) => p.evaluate(() => window.reZero?.windowControls?.setMiniMode?.(true)))
          .catch(() => notes.push('scenario 6: could not toggle mini mode'));
      };
      break;
    case 7:
      setup = async () => {
        await helpers.gotoHome();
        const p = await helpers.getPage();
        const nav = p.locator('[aria-label="Library"]').first();
        if ((await nav.count()) > 0) await nav.click({ timeout: 1500 }).catch(() => undefined);
        await p.waitForTimeout(600);
      };
      during = async () => {
        const p = await helpers.getPage();
        await p
          .evaluate(() => {
            const scroller = [...document.querySelectorAll('*')].find(
              (el) => el.scrollHeight > el.clientHeight + 100 && getComputedStyle(el).overflowY !== 'visible',
            );
            if (!scroller) return;
            let dir = 1;
            const step = () => {
              if (!window.__cpuBenchScroll) return;
              scroller.scrollTop += 40 * dir;
              if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) dir = -1;
              if (scroller.scrollTop <= 0) dir = 1;
              requestAnimationFrame(step);
            };
            window.__cpuBenchScroll = true;
            step();
          })
          .catch(() => undefined);
      };
      break;
    case 8:
      setup = async () => {
        const p = await helpers.getPage();
        await p.keyboard.press('Control+K').catch(() => undefined);
        await p.waitForTimeout(300);
      };
      during = async (tick) => {
        const p = await helpers.getPage();
        await p.keyboard.type('love', { delay: 40 }).catch(() => undefined);
        if (tick % 6 === 5) await p.keyboard.press('Control+A').catch(() => undefined);
      };
      break;
    case 9:
      setup = async () => {
        await helpers.gotoHome();
        const playing = await helpers.ensurePlaying();
        if (!playing) notes.push('scenario 9: no track was playing; seek results are idle only');
        const p = await helpers.getPage();
        const slider = p.locator('[aria-label="Seek track position"]').first();
        if ((await slider.count()) === 0) {
          const openBtn = p.locator('[aria-label="Toggle expanded now playing"]').first();
          if ((await openBtn.count()) > 0) {
            await openBtn.click({ timeout: 1500 }).catch(() => undefined);
          }
          await slider.waitFor({ state: 'attached', timeout: 3000 }).catch(() => undefined);
        }
        await p.waitForTimeout(600);
      };
      during = async (tick) => {
        const p = await helpers.getPage();
        if (tick === 0) {
          const slider = p.locator('[aria-label="Seek track position"]').first();
          const box = (await slider.count()) > 0 ? await slider.boundingBox().catch(() => null) : null;
          if (!box) {
            notes.push('scenario 9: seek slider not found');
            return;
          }
          const y = box.y + box.height / 2;
          // 20 drags: down at 20%, drag to 80%, release once.
          for (let i = 0; i < 20; i += 1) {
            const from = box.x + box.width * (i % 2 === 0 ? 0.2 : 0.8);
            const to = box.x + box.width * (i % 2 === 0 ? 0.8 : 0.2);
            await p.mouse.move(from, y);
            await p.mouse.down();
            await p.mouse.move(to, y, { steps: 8 });
            await p.mouse.up();
            await p.waitForTimeout(120);
          }
          // 30 clicks along the slider.
          for (let i = 0; i < 30; i += 1) {
            const x = box.x + box.width * (0.1 + (0.8 * ((i * 37) % 100)) / 100);
            await p.mouse.click(x, y);
            await p.waitForTimeout(60);
          }
          await slider.focus().catch(() => undefined);
        } else if (tick === 1) {
          await p.keyboard.down('ArrowRight');
        } else if (tick === 10) {
          await p.keyboard.up('ArrowRight').catch(() => undefined);
        }
      };
      break;
    case 10:
      setup = async () => {
        await helpers.gotoHome();
      };
      during = async (tick) => {
        if (tick % 2 === 0) await withMainWindow(electronApp, tick % 4 === 0 ? 'size' : 'restore').catch(() => undefined);
        const p = await helpers.getPage();
        const labels = ['Home', 'Search', 'Library', 'Settings'];
        const label = labels[tick % labels.length];
        const btn = p.locator(`[aria-label="${label}"]`).first();
        if ((await btn.count()) > 0) await btn.click({ timeout: 800 }).catch(() => undefined);
      };
      break;
    default:
      break;
  }

  try {
    await setup();
  } catch (err) {
    notes.push(`scenario ${scenario.id}: setup warning: ${err instanceof Error ? err.message : String(err)}`);
  }

  const { samples } = await runFor(electronApp, durationSec, during);

  // Cleanup scenario-specific state.
  await helpers
    .getPage()
    .then((p) => p.evaluate(() => { window.__cpuBenchScroll = false; }))
    .catch(() => undefined);
  await page
    .evaluate(() => {
      const counts = window.__cpuBench ?? { longTasks: 0, seekRequests: 0 };
      window.__cpuBenchResult = counts;
    })
    .catch(() => undefined);
  const benchResult = await page
    .evaluate(() => window.__cpuBenchResult ?? { longTasks: 0, seekRequests: 0 })
    .catch(() => ({ longTasks: 0, seekRequests: 0 }));
  extra.longTasks = benchResult.longTasks ?? 0;
  extra.seekRequests = benchResult.seekRequests ?? 0;

  return { ...summarize(samples), extra, samples };
}

function renderMarkdown(report) {
  const lines = [];
  lines.push('# Spotibai CPU benchmark report');
  lines.push('');
  lines.push(`- Date: ${report.meta.date}`);
  lines.push(`- App: ${report.meta.exe}`);
  lines.push(`- Duration per scenario: ${report.meta.durationSec}s`);
  lines.push(`- Machine: ${report.meta.machine}`);
  lines.push('');
  lines.push('Values are `percentCPUUsage` summed across processes (100 = one full CPU core).');
  lines.push('');
  lines.push('| # | Scenario | Avg total | p95 total | Peak total | Main | Renderer | GPU | Utility | Long tasks >50ms |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  const avgFor = (byType, name) => {
    const key = Object.keys(byType ?? {}).find((k) => k.toLowerCase() === name);
    return key ? byType[key].avg : 0;
  };
  for (const r of report.results) {
    const bt = r.byType ?? {};
    lines.push(
      `| ${r.id} | ${r.name} | ${r.avgTotal} | ${r.p95Total} | ${r.peakTotal} | ` +
        `${avgFor(bt, 'browser')} | ${avgFor(bt, 'tab')} | ${avgFor(bt, 'gpu')} | ${avgFor(bt, 'utility')} | ${r.extra.longTasks ?? 0} |`,
    );
  }
  lines.push('');
  if (report.notes.length > 0) {
    lines.push('## Notes');
    for (const n of report.notes) lines.push(`- ${n}`);
  }
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const exe = findPackagedExe(args.exe);
  const scenarios = SCENARIOS.filter((s) => !args.scenarios || args.scenarios.includes(s.id));
  const notes = [];

  console.log(`[cpu-bench] executable: ${exe}`);
  console.log(`[cpu-bench] duration: ${args.duration}s per scenario, ${scenarios.length} scenario(s)`);

  const electronApp = await electron.launch({ executablePath: exe, args: [] });
  await electronApp.firstWindow({ timeout: 60000 });
  // Let the splash / startup settle before measuring.
  await new Promise((r) => setTimeout(r, 5000));

  const results = [];
  for (const scenario of scenarios) {
    process.stdout.write(`[cpu-bench] scenario ${scenario.id}: ${scenario.name} ... `);
    const result = await runScenario(electronApp, scenario, args.duration, notes);
    results.push({ id: scenario.id, name: scenario.name, ...result });
    console.log(`avg ${result.avgTotal}%, p95 ${result.p95Total}%, peak ${result.peakTotal}%`);
  }

  await electronApp.close().catch(() => undefined);

  const report = {
    meta: {
      date: new Date().toISOString(),
      exe,
      durationSec: args.duration,
      machine: `${os.cpus()[0]?.model ?? 'unknown CPU'} (${os.cpus().length} cores), ${Math.round(os.totalmem() / 1073741824)} GB RAM, ${os.type()} ${os.release()}, Node ${process.version}`,
    },
    results: results.map(({ samples, ...rest }) => rest),
    notes,
  };

  const jsonOut = args.out ? path.resolve(args.out) : path.resolve('docs/cpu-bench-results.json');
  const mdOut = jsonOut.replace(/\.json$/i, '.md');
  fs.mkdirSync(path.dirname(jsonOut), { recursive: true });
  fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2));
  fs.writeFileSync(mdOut, renderMarkdown(report));
  console.log(`[cpu-bench] wrote ${jsonOut} and ${mdOut}`);
}

main().catch((err) => {
  console.error(`[cpu-bench] failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
