import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

interface TelemetrySample {
  cycle: number;
  elapsedSec: number;
  jsHeapMb: number;
  domNodes: number;
  cdpListeners: number;
  activeListeners: number;
  activeRafLoops: number;
  liveAudioNodes: number;
  lavalinkHeapUsedMb: number | null;
  lavalinkHeapAllocatedMb: number | null;
}

function parseArgInt(name: string, envKey: string, fallback: number): number {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  if (found) {
    const val = Number.parseInt(found.slice(prefix.length), 10);
    if (Number.isFinite(val) && val > 0) return val;
  }
  const envVal = process.env[envKey];
  if (envVal) {
    const val = Number.parseInt(envVal, 10);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return fallback;
}

function resolveElectronExecutable(): string {
  const candidates = [
    path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
    path.join(REPO_ROOT, 'apps', 're-zero', 'node_modules', 'electron', 'dist', 'electron.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Electron executable not found in node_modules. Run `npm install` first.');
}

async function queryLavalinkJvmStats(
  userDataDir: string,
): Promise<{ usedMb: number; allocatedMb: number } | null> {
  try {
    const secretPath = path.join(userDataDir, 'lavalink-secret.json');
    if (!fs.existsSync(secretPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(secretPath, 'utf8')) as { password?: string };
    if (!parsed.password) return null;
    const res = await fetch('http://127.0.0.1:2333/v4/stats', {
      headers: { Authorization: parsed.password },
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      memory?: { used?: number; allocated?: number };
    };
    if (!data.memory || typeof data.memory.used !== 'number') return null;
    return {
      usedMb: Math.round((data.memory.used / (1024 * 1024)) * 10) / 10,
      allocatedMb: Math.round(((data.memory.allocated ?? 0) / (1024 * 1024)) * 10) / 10,
    };
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const totalCycles = parseArgInt('cycles', 'STRESS_CYCLES', 1000);
  const sampleEvery = parseArgInt('sample-every', 'STRESS_SAMPLE_EVERY', 100);
  const electronExe = resolveElectronExecutable();
  const appEntry = path.join(REPO_ROOT, 'apps', 're-zero');

  // Verify renderer & electron dist are built
  if (
    !fs.existsSync(path.join(appEntry, 'dist', 'index.html')) ||
    !fs.existsSync(path.join(appEntry, 'dist-electron', 'main.cjs'))
  ) {
    throw new Error('App build missing. Run `npm run build` before `npm run stress`.');
  }

  const tempPortableDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-stress-'));
  const tempDataDir = path.join(tempPortableDir, 'data');

  console.log(`\n=== Spotibai Automated Memory-Leak Stress Test ===`);
  console.log(`Cycles:        ${totalCycles} (sampling every ${sampleEvery})`);
  console.log(`Electron:      ${electronExe}`);
  console.log(`Isolated Dir:  ${tempPortableDir}\n`);

  const startedAt = Date.now();
  const samples: TelemetrySample[] = [];

  const electronApp = await electron.launch({
    executablePath: electronExe,
    args: [appEntry, '--js-flags=--expose-gc'],
    env: {
      ...process.env,
      SPOTIBAI_STRESS_MODE: '1',
      SPOTIBAI_PORTABLE_DIR: tempPortableDir,
    },
  });

  try {
    const page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(1500);

    // Dismiss startup splash if still visible so we can drive the full UI immediately
    const continueBtn = page.getByRole('button', { name: /Continue Anyway/i });
    if (await continueBtn.isVisible().catch(() => false)) {
      await continueBtn.click().catch(() => {});
      await page.waitForTimeout(200);
    }

    // Create CDP session for forced GC + DOM counters
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('HeapProfiler.enable');

    const collectSample = async (cycle: number): Promise<TelemetrySample> => {
      // Force GC twice to flush weak refs & detached wrappers
      await cdp.send('HeapProfiler.collectGarbage');
      await page.evaluate(() => {
        const w = window as unknown as { gc?: () => void };
        if (typeof w.gc === 'function') {
          w.gc();
          w.gc();
        }
      });
      await page.waitForTimeout(60);

      const domCounters = (await cdp.send('Memory.getDOMCounters')) as {
        documents: number;
        nodes: number;
        jsEventListeners: number;
      };

      const telemetry = await page.evaluate(() => {
        const fn = (window as unknown as {
          __spotibaiTelemetry?: () => {
            activeListeners: number;
            activeRafLoops: number;
            liveAudioNodes: number;
            jsHeapUsedBytes: number;
          };
        }).__spotibaiTelemetry;
        if (fn) return fn();
        const perf = performance as Performance & {
          memory?: { usedJSHeapSize: number };
        };
        return {
          activeListeners: 0,
          activeRafLoops: 0,
          liveAudioNodes: 0,
          jsHeapUsedBytes: perf.memory?.usedJSHeapSize ?? 0,
        };
      });

      const lavalinkJvm = await queryLavalinkJvmStats(tempDataDir);

      const sample: TelemetrySample = {
        cycle,
        elapsedSec: Math.round(((Date.now() - startedAt) / 1000) * 10) / 10,
        jsHeapMb: Math.round((telemetry.jsHeapUsedBytes / (1024 * 1024)) * 100) / 100,
        domNodes: domCounters.nodes,
        cdpListeners: domCounters.jsEventListeners,
        activeListeners: telemetry.activeListeners,
        activeRafLoops: telemetry.activeRafLoops,
        liveAudioNodes: telemetry.liveAudioNodes,
        lavalinkHeapUsedMb: lavalinkJvm?.usedMb ?? null,
        lavalinkHeapAllocatedMb: lavalinkJvm?.allocatedMb ?? null,
      };
      samples.push(sample);

      console.log(
        `[cycle ${String(cycle).padStart(4, ' ')}] heap=${sample.jsHeapMb.toFixed(2)}MB  dom=${sample.domNodes}  listeners=${sample.cdpListeners}(hook:${sample.activeListeners})  raf=${sample.activeRafLoops}  audioNodes=${sample.liveAudioNodes}${sample.lavalinkHeapUsedMb !== null ? `  jvm=${sample.lavalinkHeapUsedMb}MB` : ''}`,
      );
      return sample;
    };

    // Baseline sample (cycle 0)
    await collectSample(0);

    // High-risk stress actions rotated rapidly across cycles
    for (let cycle = 1; cycle <= totalCycles; cycle += 1) {
      const actionIdx = cycle % 6;

      if (actionIdx === 1) {
        // 1. Open/close EQ & Speed popover, switch tabs, fire wheel event on Speed ruler
        const eqBtn = page.locator('button[title*="EQ"], button[aria-label*="EQ"]').first();
        if (await eqBtn.isVisible().catch(() => false)) {
          await eqBtn.click({ force: true }).catch(() => {});
          const speedTab = page.getByRole('button', { name: /Speed & FX/i }).first();
          if (await speedTab.isVisible().catch(() => false)) {
            await speedTab.click({ force: true }).catch(() => {});
            const ruler = page.locator('[aria-label*="Speed"], [role="slider"]').first();
            if (await ruler.isVisible().catch(() => false)) {
              await ruler.dispatchEvent('wheel', { deltaY: cycle % 2 === 0 ? 40 : -40 }).catch(() => {});
            }
          }
          const eqTab = page.getByRole('button', { name: /^EQ$/i }).first();
          if (await eqTab.isVisible().catch(() => false)) {
            await eqTab.click({ force: true }).catch(() => {});
          }
          await page.keyboard.press('Escape').catch(() => {});
        }
      } else if (actionIdx === 2) {
        // 2. Navigate to Settings & morph between Settings sections + textures
        const settingsBtn = page.locator('button[aria-label="Settings"], button[title="Settings"]').first();
        if (await settingsBtn.isVisible().catch(() => false)) {
          await settingsBtn.click({ force: true }).catch(() => {});
          const sectionNames = ['Appearance', 'Playback', 'Cache & Storage', 'Diagnostics'];
          const pick = sectionNames[(cycle >> 1) % sectionNames.length];
          const secBtn = page.getByRole('button', { name: pick, exact: true }).first();
          if (await secBtn.isVisible().catch(() => false)) {
            await secBtn.click({ force: true }).catch(() => {});
          }
          if (pick === 'Appearance') {
            const texNames = ['Film Grain', 'Topographic', 'Fabric', 'None'];
            const texBtn = page.getByRole('button', { name: texNames[cycle % texNames.length] }).first();
            if (await texBtn.isVisible().catch(() => false)) {
              await texBtn.click({ force: true }).catch(() => {});
            }
          }
        }
      } else if (actionIdx === 3) {
        // 3. Navigate Home <-> Library <-> Search (LiquidMorph view switches)
        const navLabels = ['Home', 'Search', 'Library'];
        const target = navLabels[cycle % navLabels.length];
        const navBtn = page.locator(`button[aria-label="${target}"], button[title="${target}"]`).first();
        if (await navBtn.isVisible().catch(() => false)) {
          await navBtn.click({ force: true }).catch(() => {});
        }
      } else if (actionIdx === 4) {
        // 4. Open & close Command Palette (Ctrl+K) + Queue Drawer
        await page.keyboard.press('Control+k').catch(() => {});
        await page.keyboard.press('Escape').catch(() => {});
        const queueBtn = page.locator('button[aria-label*="Queue"], button[title*="Queue"]').first();
        if (await queueBtn.isVisible().catch(() => false)) {
          await queueBtn.click({ force: true }).catch(() => {});
          await queueBtn.click({ force: true }).catch(() => {});
        }
      } else if (actionIdx === 5) {
        // 5. Open & close right-click context menu on a track (if visible) or artist link
        const homeBtn = page.locator('button[aria-label="Home"], button[title="Home"]').first();
        if (await homeBtn.isVisible().catch(() => false)) {
          await homeBtn.click({ force: true }).catch(() => {});
        }
        const trackCard = page.locator('[data-track-card], [role="listitem"]').first();
        if (await trackCard.isVisible().catch(() => false)) {
          await trackCard.click({ button: 'right', force: true }).catch(() => {});
          await page.keyboard.press('Escape').catch(() => {});
        }
      } else {
        // 6. Exercise playback controls (next/prev/play-pause shortcuts & state transitions)
        const nextBtn = page.locator('button[aria-label*="Next"], button[title*="Next"]').first();
        if (await nextBtn.isVisible().catch(() => false)) {
          await nextBtn.click({ force: true }).catch(() => {});
        }
      }

      if (cycle % sampleEvery === 0 || cycle === totalCycles) {
        await collectSample(cycle);
      }
    }

    // Evaluate trend after warm-up (compare cycle >= sampleEvery to final cycle)
    const warmup = samples.length >= 2 ? samples[1] : samples[0];
    const final = samples[samples.length - 1];
    const heapDeltaMb = Math.round((final.jsHeapMb - warmup.jsHeapMb) * 100) / 100;
    const domDelta = final.domNodes - warmup.domNodes;
    const listenerDelta = final.cdpListeners - warmup.cdpListeners;
    const maxRafLoops = Math.max(...samples.map((s) => s.activeRafLoops));
    const maxAudioNodes = Math.max(...samples.map((s) => s.liveAudioNodes));
    const maxJvmMb = samples.reduce(
      (max, s) => (s.lavalinkHeapUsedMb !== null ? Math.max(max, s.lavalinkHeapUsedMb) : max),
      0,
    );

    const passed =
      heapDeltaMb <= 25 &&
      domDelta <= 1500 &&
      final.activeRafLoops <= 8 &&
      maxJvmMb <= 512;

    const report = {
      timestamp: new Date().toISOString(),
      totalCycles,
      sampleEvery,
      passed,
      summary: {
        warmupCycle: warmup.cycle,
        finalCycle: final.cycle,
        warmupHeapMb: warmup.jsHeapMb,
        finalHeapMb: final.jsHeapMb,
        heapDeltaMb,
        warmupDomNodes: warmup.domNodes,
        finalDomNodes: final.domNodes,
        domDelta,
        listenerDelta,
        maxRafLoops,
        maxAudioNodes,
        maxLavalinkJvmMb: maxJvmMb || null,
      },
      samples,
    };

    const docsDir = path.join(REPO_ROOT, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(
      path.join(docsDir, 'stress-test-results.json'),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    );

    const mdLines = [
      '# Spotibai Memory-Leak Stress Test Results',
      '',
      `- **Date:** ${report.timestamp}`,
      `- **Total Cycles:** ${totalCycles} (sampled every ${sampleEvery} cycles with forced GC)`,
      `- **Status:** ${passed ? 'PASS (Flat memory trend after GC)' : 'FAIL (Potential leak detected)'}`,
      `- **JS Heap (warm-up → final):** ${warmup.jsHeapMb.toFixed(2)} MB → ${final.jsHeapMb.toFixed(2)} MB (Δ ${heapDeltaMb >= 0 ? '+' : ''}${heapDeltaMb.toFixed(2)} MB)`,
      `- **DOM Nodes (warm-up → final):** ${warmup.domNodes} → ${final.domNodes} (Δ ${domDelta >= 0 ? '+' : ''}${domDelta})`,
      `- **CDP Event Listeners (warm-up → final):** ${warmup.cdpListeners} → ${final.cdpListeners} (Δ ${listenerDelta >= 0 ? '+' : ''}${listenerDelta})`,
      `- **Max Active rAF Loops:** ${maxRafLoops}`,
      `- **Max Live AudioNodes:** ${maxAudioNodes}`,
      `- **Max Lavalink JVM Heap:** ${maxJvmMb > 0 ? `${maxJvmMb.toFixed(1)} MB / 512 MB (-Xmx512m)` : 'N/A (isolated renderer-only run)'}`,
      '',
      '| Cycle | Elapsed (s) | JS Heap (MB) | DOM Nodes | CDP Listeners | Hook Listeners | rAF Loops | AudioNodes |',
      '|------:|------------:|-------------:|----------:|--------------:|---------------:|----------:|-----------:|',
      ...samples.map(
        (s) =>
          `| ${s.cycle} | ${s.elapsedSec.toFixed(1)} | ${s.jsHeapMb.toFixed(2)} | ${s.domNodes} | ${s.cdpListeners} | ${s.activeListeners} | ${s.activeRafLoops} | ${s.liveAudioNodes} |`,
      ),
      '',
    ];
    fs.writeFileSync(path.join(docsDir, 'stress-test-results.md'), mdLines.join('\n'), 'utf8');

    console.log(`\n=== Stress Test Summary ===`);
    console.log(`Result:     ${passed ? 'PASS' : 'FAIL'}`);
    console.log(`Heap Delta: ${heapDeltaMb >= 0 ? '+' : ''}${heapDeltaMb.toFixed(2)} MB (${warmup.jsHeapMb} -> ${final.jsHeapMb} MB)`);
    console.log(`DOM Delta:  ${domDelta >= 0 ? '+' : ''}${domDelta}`);
    console.log(`Report:     docs/stress-test-results.md\n`);

    if (!passed) {
      process.exitCode = 1;
    }
  } finally {
    await electronApp.close().catch(() => {});
    try {
      fs.rmSync(tempPortableDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp handle lag
    }
  }
}

main().catch((err) => {
  console.error('[stress] Fatal error:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
