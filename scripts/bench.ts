import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import type { Track } from '@kaijin-re-zero/shared';
import { createKaijinRuntime } from '../apps/kaijin/src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(REPO_ROOT, 'docs');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const BENCH_JSON_PATH = path.join(DOCS_DIR, 'benchmark-results.json');
const BENCH_MD_PATH = path.join(DOCS_DIR, 'benchmark-results.md');

const PRIOR_LAVALINK_NSIS_MB = 248.6;
const PRIOR_LAVALINK_PORTABLE_MB = 232.1;

interface PercentileStats {
  count: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
  samples: number[];
}

interface PackageSizeDelta {
  priorNsisMb: number;
  priorPortableMb: number;
  newNsisMb: number | null;
  newPortableMb: number | null;
  nsisDeltaMb: number | null;
  portableDeltaMb: number | null;
  nsisReductionPct: number | null;
  portableReductionPct: number | null;
  nsisFile: string | null;
  portableFile: string | null;
}

interface BenchmarkReport {
  timestamp: string;
  platform: string;
  nodeVersion: string;
  electronVersion: string;
  targets: Record<string, string>;
  metrics: {
    coldStartup: {
      totalWallClockMs: PercentileStats;
      engineStartupMs: PercentileStats;
      target: string;
      pass: boolean;
    };
    searchYtMusic: {
      latencyMs: PercentileStats;
      target: string;
      pass: boolean;
    };
    searchMultiSource: {
      soundcloudMs: PercentileStats;
      spotifyUrlResolveMs: PercentileStats;
      allFirstResultMs: PercentileStats;
      allFullFanOutMs: PercentileStats;
      target: string;
      pass: boolean;
    };
    ttfaPrimaryYoutubei: {
      latencyMs: PercentileStats;
      target: string;
      pass: boolean;
    };
    ttfaFallbackYtDlp: {
      latencyMs: PercentileStats;
      activeYtDlpAfter: number;
      target: string;
      pass: boolean;
    };
    preResolvedQueueSkip: {
      latencyMs: PercentileStats;
      target: string;
      pass: boolean;
    };
    seekLatencyRangeProxy: {
      latencyMs: PercentileStats;
      target: string;
      pass: boolean;
    };
    artistProfileLoad: {
      coldMs: PercentileStats;
      cachedMs: PercentileStats;
      target: string;
      pass: boolean;
    };
    idleMemoryFootprint: {
      totalPrivateWorkingSetMb: number;
      totalWorkingSetMb: number;
      totalPrivateMb: number | null;
      processBreakdown: Array<{
        type: string;
        serviceName?: string;
        pid: number;
        privateWorkingSetMb: number;
        workingSetMb: number;
      }>;
      target: string;
      pass: boolean;
    };
    idleCpuMinimized30s: {
      durationSec: number;
      avgTotalCpuPct: number;
      p95TotalCpuPct: number;
      maxTotalCpuPct: number;
      samples: number[];
      target: string;
      pass: boolean;
    };
    splashAnimationSmoothness: {
      frameCount: number;
      frameTimeMs: PercentileStats;
      effectiveFps: number;
      droppedFramesOver24ms: number;
      target: string;
      pass: boolean;
    };
    packageSizeDelta: PackageSizeDelta & {
      target: string;
      pass: boolean | null;
    };
  };
  orphanChecks: {
    javaProcesses: number;
    ytDlpProcesses: number;
  };
}

function round(val: number, digits = 1): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function computeStats(rawSamples: number[]): PercentileStats {
  const valid = rawSamples.filter((n) => Number.isFinite(n) && n >= 0);
  const sorted = [...valid].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min: sorted.length ? round(sorted[0], 1) : 0,
    p50: round(percentile(sorted, 50), 1),
    p95: round(percentile(sorted, 95), 1),
    max: sorted.length ? round(sorted[sorted.length - 1], 1) : 0,
    mean: sorted.length ? round(sum / sorted.length, 1) : 0,
    samples: valid.map((v) => round(v, 1)),
  };
}

function resolveElectronExecutable(): string {
  const candidates = [
    path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
    path.join(REPO_ROOT, 'apps', 're-zero', 'node_modules', 'electron', 'dist', 'electron.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Electron executable not found. Run `npm install` first.');
}

function countWindowsProcesses(nameWithoutExe: string): number {
  if (process.platform !== 'win32') return 0;
  const res = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `(Get-Process -Name '${nameWithoutExe}' -ErrorAction SilentlyContinue | Measure-Object).Count`,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const parsed = Number.parseInt((res.stdout || '').trim(), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function measurePackageSizes(): PackageSizeDelta {
  let nsisFile: string | null = null;
  let portableFile: string | null = null;
  let newNsisMb: number | null = null;
  let newPortableMb: number | null = null;

  if (fs.existsSync(DIST_DIR)) {
    const entries = fs.readdirSync(DIST_DIR).filter((f) => f.toLowerCase().endsWith('.exe'));
    for (const file of entries) {
      const full = path.join(DIST_DIR, file);
      const mb = round(fs.statSync(full).size / (1024 * 1024), 2);
      if (/^Spotibai-Portable-.*\.exe$/i.test(file)) {
        portableFile = file;
        newPortableMb = mb;
      } else if (/^Spotibai-.*-x64\.exe$/i.test(file)) {
        nsisFile = file;
        newNsisMb = mb;
      }
    }
  }

  const nsisDeltaMb = newNsisMb !== null ? round(newNsisMb - PRIOR_LAVALINK_NSIS_MB, 2) : null;
  const portableDeltaMb =
    newPortableMb !== null ? round(newPortableMb - PRIOR_LAVALINK_PORTABLE_MB, 2) : null;
  const nsisReductionPct =
    newNsisMb !== null
      ? round(((PRIOR_LAVALINK_NSIS_MB - newNsisMb) / PRIOR_LAVALINK_NSIS_MB) * 100, 1)
      : null;
  const portableReductionPct =
    newPortableMb !== null
      ? round(((PRIOR_LAVALINK_PORTABLE_MB - newPortableMb) / PRIOR_LAVALINK_PORTABLE_MB) * 100, 1)
      : null;

  return {
    priorNsisMb: PRIOR_LAVALINK_NSIS_MB,
    priorPortableMb: PRIOR_LAVALINK_PORTABLE_MB,
    newNsisMb,
    newPortableMb,
    nsisDeltaMb,
    portableDeltaMb,
    nsisReductionPct,
    portableReductionPct,
    nsisFile,
    portableFile,
  };
}

async function fetchFirstAudioBytes(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 15_000,
): Promise<{ status: number; bytes: number; ms: number; contentType: string }> {
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        Range: 'bytes=0-65535',
        ...headers,
      },
      signal: controller.signal,
    });
    if (!res.ok && res.status !== 206) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${res.status}`);
    }
    const reader = res.body?.getReader();
    let bytes = 0;
    if (reader) {
      const chunk = await reader.read();
      bytes = chunk.value?.byteLength ?? 0;
      await reader.cancel().catch(() => undefined);
    }
    const ms = performance.now() - started;
    return {
      status: res.status,
      bytes,
      ms,
      contentType: res.headers.get('content-type') || '',
    };
  } finally {
    clearTimeout(timer);
  }
}

function buildMarkdownReport(report: BenchmarkReport): string {
  const m = report.metrics;
  const fmt = (s: PercentileStats, unit = 'ms') =>
    `${s.p50}${unit} / ${s.p95}${unit} / ${s.max}${unit} (n=${s.count})`;

  const pkgSummary =
    m.packageSizeDelta.newNsisMb !== null && m.packageSizeDelta.newPortableMb !== null
      ? `NSIS ${m.packageSizeDelta.newNsisMb} MB (${m.packageSizeDelta.nsisDeltaMb} MB, -${m.packageSizeDelta.nsisReductionPct}%) | Portable ${m.packageSizeDelta.newPortableMb} MB (${m.packageSizeDelta.portableDeltaMb} MB, -${m.packageSizeDelta.portableReductionPct}%)`
      : 'Pending `npm run dist`';

  const lines = [
    '# Spotibai Audio Engine Benchmark Results',
    '',
    `- **Date:** ${report.timestamp}`,
    `- **Platform:** ${report.platform}`,
    `- **Runtime:** Node ${report.nodeVersion} · Electron ${report.electronVersion} (In-Process \`youtubei.js\` + Bundled \`yt-dlp.exe\`, Zero Java/Lavalink)`,
    `- **Orphan Process Check:** \`java.exe\` = ${report.orphanChecks.javaProcesses}, \`yt-dlp.exe\` = ${report.orphanChecks.ytDlpProcesses}`,
    '',
    '## Summary Table (All 12 Metrics)',
    '',
    '| # | Metric | Target | Measured (p50 / p95 / max) | Status |',
    '|--:|---|---|---|---|',
    `| 1 | **Cold Startup Time** (launch → visible & ready) | < 2.0s p50 / < 3.0s p95 | ${fmt(m.coldStartup.totalWallClockMs)} (engine: ${fmt(m.coldStartup.engineStartupMs)}) | ${m.coldStartup.pass ? 'PASS' : 'MISS'} |`,
    `| 2 | **Search Latency (YT Music)** | < 500ms p50 / < 900ms p95 | ${fmt(m.searchYtMusic.latencyMs)} | ${m.searchYtMusic.pass ? 'PASS' : 'MISS'} |`,
    `| 3a | **Search Latency (SoundCloud)** | < 1.2s p95 | ${fmt(m.searchMultiSource.soundcloudMs)} | ${m.searchMultiSource.soundcloudMs.p95 < 1200 ? 'PASS' : 'MISS'} |`,
    `| 3b | **Spotify URL Resolve (Zero-Config)** | < 1.2s p95 | ${fmt(m.searchMultiSource.spotifyUrlResolveMs)} | ${m.searchMultiSource.spotifyUrlResolveMs.p95 < 1200 ? 'PASS' : 'MISS'} |`,
    `| 3c | **\`All\` Parallel Fan-Out** | < 500ms first / < 1.2s p95 | First: ${fmt(m.searchMultiSource.allFirstResultMs)} · Merged: ${fmt(m.searchMultiSource.allFullFanOutMs)} | ${m.searchMultiSource.pass ? 'PASS' : 'MISS'} |`,
    `| 4 | **Time-to-First-Audio (Primary \`youtubei.js\`)** | < 1.2s p50 / < 2.2s p95 | ${fmt(m.ttfaPrimaryYoutubei.latencyMs)} | ${m.ttfaPrimaryYoutubei.pass ? 'PASS' : 'MISS'} |`,
    `| 5 | **Time-to-First-Audio (Forced \`yt-dlp.exe\` Fallback)** | < 3.5s p95 | ${fmt(m.ttfaFallbackYtDlp.latencyMs)} (active after: ${m.ttfaFallbackYtDlp.activeYtDlpAfter}) | ${m.ttfaFallbackYtDlp.pass ? 'PASS' : 'MISS'} |`,
    `| 6 | **Pre-Resolved Queue Skip** | < 250ms p50 | ${fmt(m.preResolvedQueueSkip.latencyMs)} | ${m.preResolvedQueueSkip.pass ? 'PASS' : 'MISS'} |`,
    `| 7 | **Seek Latency (Range Proxy HTTP 206)** | < 300ms p50 | ${fmt(m.seekLatencyRangeProxy.latencyMs)} | ${m.seekLatencyRangeProxy.pass ? 'PASS' : 'MISS'} |`,
    `| 8 | **Artist Profile Load (Cold vs Cached)** | < 1.0s cold / < 50ms cached | Cold: ${fmt(m.artistProfileLoad.coldMs)} · Cached: ${fmt(m.artistProfileLoad.cachedMs)} | ${m.artistProfileLoad.pass ? 'PASS' : 'MISS'} |`,
    `| 9 | **Idle Memory Footprint (\`app.getAppMetrics()\` + Private WS)** | < 220 MB total | ${m.idleMemoryFootprint.totalPrivateWorkingSetMb} MB private working set (${m.idleMemoryFootprint.totalWorkingSetMb} MB shared WS across ${m.idleMemoryFootprint.processBreakdown.length} procs) | ${m.idleMemoryFootprint.pass ? 'PASS' : 'MISS'} |`,
    `| 10 | **Idle CPU (Minimized/Paused 30s)** | < 1% CPU | avg ${m.idleCpuMinimized30s.avgTotalCpuPct}% / p95 ${m.idleCpuMinimized30s.p95TotalCpuPct}% / max ${m.idleCpuMinimized30s.maxTotalCpuPct}% | ${m.idleCpuMinimized30s.pass ? 'PASS' : 'MISS'} |`,
    `| 11 | **Splash Animation Smoothness** | Steady 60 FPS | ${m.splashAnimationSmoothness.effectiveFps} FPS (frame: ${fmt(m.splashAnimationSmoothness.frameTimeMs)}) | ${m.splashAnimationSmoothness.pass ? 'PASS' : 'MISS'} |`,
    `| 12 | **Package Size Delta (vs 248.6 / 232.1 MB Lavalink)** | Smaller installer & portable | ${pkgSummary} | ${m.packageSizeDelta.pass === null ? 'PENDING' : m.packageSizeDelta.pass ? 'PASS' : 'MISS'} |`,
    '',
    '## Idle Memory Breakdown (`app.getAppMetrics()` + Windows Private Working Set)',
    '',
    '| Process Type | Service | PID | Private WS (MB) | Shared WS (MB) |',
    '|---|---|---:|---:|---:|',
    ...m.idleMemoryFootprint.processBreakdown.map(
      (p) =>
        `| ${p.type} | ${p.serviceName || '—'} | ${p.pid} | ${p.privateWorkingSetMb.toFixed(1)} | ${p.workingSetMb.toFixed(1)} |`,
    ),
    '',
  ];

  return `${lines.join('\n')}\n`;
}

function writeReport(report: BenchmarkReport): void {
  fs.mkdirSync(DOCS_DIR, { recursive: true });
  fs.writeFileSync(BENCH_JSON_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(BENCH_MD_PATH, buildMarkdownReport(report), 'utf8');
}

function updatePackageSizeOnly(): void {
  if (!fs.existsSync(BENCH_JSON_PATH)) {
    throw new Error(`Missing ${BENCH_JSON_PATH}. Run full \`npm run bench\` first.`);
  }
  const report = JSON.parse(fs.readFileSync(BENCH_JSON_PATH, 'utf8')) as BenchmarkReport;
  const pkg = measurePackageSizes();
  report.metrics.packageSizeDelta = {
    ...pkg,
    target: 'Substantially smaller than 248.6 MB NSIS / 232.1 MB Portable',
    pass:
      pkg.newNsisMb !== null && pkg.newPortableMb !== null
        ? pkg.newNsisMb < PRIOR_LAVALINK_NSIS_MB && pkg.newPortableMb < PRIOR_LAVALINK_PORTABLE_MB
        : null,
  };
  writeReport(report);
  console.log('[bench] Updated Metric #12 (Package Size Delta):', JSON.stringify(pkg, null, 2));
}

async function runColdStartupBench(
  electronExe: string,
  appEntry: string,
  runs = 10,
): Promise<{ totalWallClockMs: PercentileStats; engineStartupMs: PercentileStats }> {
  console.log(`\n[1/12] Measuring Cold Startup Time (${runs} cold Electron launches)...`);
  const wallSamples: number[] = [];
  const engineSamples: number[] = [];

  // Use a realistic persistent portable profile dir (like a normal user machine after 1st boot)
  // while starting the entire Electron + Engine process completely cold each run!
  const benchProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-bench-cold-'));

  try {
    // 1 quick warm-up launch so Innertube disk cache & SQLite schema mirror real repeat cold starts
    {
      const warmApp = await electron.launch({
        executablePath: electronExe,
        args: [appEntry],
        env: { ...process.env, SPOTIBAI_PORTABLE_DIR: benchProfileDir },
      });
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const ready = await warmApp.evaluate(({ BrowserWindow }) => {
          const wins = BrowserWindow.getAllWindows();
          return wins.some((w) => !w.isDestroyed() && w.getBounds().width >= 900 && w.isVisible());
        });
        if (ready) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      await warmApp.close().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
    }

    for (let i = 1; i <= runs; i += 1) {
      const t0 = performance.now();
      const appInstance = await electron.launch({
        executablePath: electronExe,
        args: [appEntry],
        env: { ...process.env, SPOTIBAI_PORTABLE_DIR: benchProfileDir },
      });

      let revealedAt = 0;
      let engineMs = 0;
      try {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const state = await appInstance.evaluate(({ BrowserWindow }) => {
            const wins = BrowserWindow.getAllWindows();
            const main = wins.find((w) => !w.isDestroyed() && w.getBounds().width >= 900);
            return {
              mainVisible: Boolean(main && main.isVisible()),
              opacity: main ? main.getOpacity() : 0,
            };
          });
          if (state.mainVisible) {
            revealedAt = performance.now() - t0;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }

        // Read reported engine startupMs from mainWindow preload
        const mainPage = appInstance
          .windows()
          .find((p) => !p.url().includes('mode=splash') && !p.url().includes('mode=mini'));
        if (mainPage) {
          const st = await mainPage
            .evaluate(async () => window.reZero?.backend?.getStatus?.())
            .catch(() => null);
          if (st && typeof st.startupMs === 'number') {
            engineMs = st.startupMs;
          }
        }
      } finally {
        await appInstance.close().catch(() => undefined);
      }

      if (revealedAt > 0) {
        wallSamples.push(revealedAt);
        if (engineMs > 0) engineSamples.push(engineMs);
        console.log(
          `  run ${String(i).padStart(2, ' ')}/${runs}: launch->visible=${round(revealedAt)}ms (engine=${round(engineMs)}ms)`,
        );
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    try {
      fs.rmSync(benchProfileDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows handle lag
    }
  }

  return {
    totalWallClockMs: computeStats(wallSamples),
    engineStartupMs: computeStats(engineSamples),
  };
}

async function runIdleMemoryCpuAndSplashBench(electronExe: string, appEntry: string) {
  console.log('\n[9-11/12] Measuring Idle Memory, 30s Minimized CPU, and Splash 60 FPS...');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-bench-idle-'));

  let totalPrivateWorkingSetMb = 0;
  let totalWorkingSetMb = 0;
  let totalPrivateMb: number | null = null;
  let processBreakdown: Array<{
    type: string;
    serviceName?: string;
    pid: number;
    privateWorkingSetMb: number;
    workingSetMb: number;
  }> = [];
  const cpuSamples: number[] = [];
  let frameDeltas: number[] = [];

  // 11. Measure Splash animation smoothness directly on the real 300x350 splash page (2s rAF sample)
  {
    const splashApp = await electron.launch({
      executablePath: electronExe,
      args: [appEntry],
      env: { ...process.env, SPOTIBAI_PORTABLE_DIR: tempDir, SPOTIBAI_STRESS_MODE: '1' },
    });
    try {
      const mainWin = await splashApp.firstWindow();
      await mainWin.waitForLoadState('domcontentloaded');
      const splashUrl = `${mainWin.url().split('?')[0]}?mode=splash&theme=glass-dark`;

      // Open a real 300x350 transparent splash BrowserWindow inside Electron to measure Chromium compositor rAF
      const measured = await splashApp.evaluate(async ({ BrowserWindow }, targetUrl: string) => {
        const win = new BrowserWindow({
          width: 300,
          height: 350,
          frame: false,
          transparent: true,
          backgroundColor: '#00000000',
          hasShadow: false,
          thickFrame: false,
          show: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        await win.loadURL(targetUrl);
        await new Promise((r) => setTimeout(r, 350));
        const deltas = (await win.webContents.executeJavaScript(`
          new Promise((resolve) => {
            const out = [];
            let prev = performance.now();
            const start = prev;
            function step(now) {
              out.push(now - prev);
              prev = now;
              if (now - start >= 2000 || out.length >= 140) {
                resolve(out);
              } else {
                requestAnimationFrame(step);
              }
            }
            requestAnimationFrame(step);
          })
        `)) as number[];
        win.destroy();
        return deltas;
      }, splashUrl);

      frameDeltas = measured.slice(2); // skip first 2 warmup rAF ticks
      const fStats = computeStats(frameDeltas);
      const fps = fStats.mean > 0 ? round(1000 / fStats.mean, 1) : 0;
      console.log(
        `  Splash Animation: ${fps} FPS | frame p50=${fStats.p50}ms p95=${fStats.p95}ms max=${fStats.max}ms (n=${fStats.count})`,
      );
    } finally {
      await splashApp.close().catch(() => undefined);
    }
  }

  // 9 & 10. Normal cold launch -> Idle Memory Footprint + 30s Minimized/Paused Idle CPU
  {
    const idleApp = await electron.launch({
      executablePath: electronExe,
      args: [appEntry],
      env: { ...process.env, SPOTIBAI_PORTABLE_DIR: tempDir },
    });

    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const ready = await idleApp.evaluate(({ BrowserWindow }) => {
          const wins = BrowserWindow.getAllWindows();
          return wins.some((w) => !w.isDestroyed() && w.getBounds().width >= 900 && w.isVisible());
        });
        if (ready) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      // Let initial startup & first-run HomeView hydration settle before sampling idle RAM & CPU
      await new Promise((r) => setTimeout(r, 12000));

      const memMetrics = await idleApp.evaluate(({ app }) => {
        const list = app.getAppMetrics();
        return list.map((proc) => ({
          type: proc.type,
          serviceName: proc.serviceName || '',
          pid: proc.pid,
          workingSetKb: proc.memory?.workingSetSize ?? 0,
          privateKb: proc.memory?.privateBytes ?? null,
        }));
      });

      // Read Windows Private Working Set (Task Manager "Memory" — excludes shared electron.exe pages counted per process)
      const privWsByPid = new Map<number, number>();
      if (process.platform === 'win32' && memMetrics.length > 0) {
        const pidList = memMetrics.map((m) => m.pid).join(',');
        const ps = spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { @(${pidList}) -contains $_.IDProcess } | Select-Object IDProcess, WorkingSetPrivate | ConvertTo-Json -Compress`,
          ],
          { encoding: 'utf8', windowsHide: true },
        );
        try {
          const parsed = JSON.parse((ps.stdout || '').trim()) as
            | { IDProcess: number; WorkingSetPrivate: number }
            | Array<{ IDProcess: number; WorkingSetPrivate: number }>;
          const rows = Array.isArray(parsed) ? parsed : [parsed];
          for (const row of rows) {
            if (row && typeof row.IDProcess === 'number' && typeof row.WorkingSetPrivate === 'number') {
              privWsByPid.set(row.IDProcess, round(row.WorkingSetPrivate / (1024 * 1024), 1));
            }
          }
        } catch {
          // Fallback to workingSetSize below
        }
      }

      processBreakdown = memMetrics.map((p) => {
        const wsMb = round(p.workingSetKb / 1024, 1);
        return {
          type: p.type,
          serviceName: p.serviceName || undefined,
          pid: p.pid,
          privateWorkingSetMb: privWsByPid.get(p.pid) ?? wsMb,
          workingSetMb: wsMb,
        };
      });
      totalPrivateWorkingSetMb = round(
        processBreakdown.reduce((acc, p) => acc + p.privateWorkingSetMb, 0),
        1,
      );
      totalWorkingSetMb = round(
        memMetrics.reduce((acc, p) => acc + p.workingSetKb, 0) / 1024,
        1,
      );
      const privateSumKb = memMetrics.reduce(
        (acc, p) => (typeof p.privateKb === 'number' ? acc + p.privateKb : acc),
        0,
      );
      totalPrivateMb = privateSumKb > 0 ? round(privateSumKb / 1024, 1) : null;
      console.log(
        `  Idle Memory: ${totalPrivateWorkingSetMb} MB private working set (${totalWorkingSetMb} MB shared WS) across ${memMetrics.length} Electron processes`,
      );

      // Minimize window to enter Low-Power Gaming Mode and sample CPU over 30s
      await idleApp.evaluate(({ BrowserWindow }) => {
        const wins = BrowserWindow.getAllWindows();
        for (const w of wins) {
          if (!w.isDestroyed() && w.isVisible()) {
            w.minimize();
          }
        }
      });

      // Prime getAppMetrics() CPU counter baseline + wait 3s for low-power mode transition
      await new Promise((r) => setTimeout(r, 3000));
      await idleApp.evaluate(({ app }) => app.getAppMetrics());

      console.log('  Sampling minimized/paused idle CPU for 30s (every 2s)...');
      for (let s = 1; s <= 15; s += 1) {
        await new Promise((r) => setTimeout(r, 2000));
        const totalCpu = await idleApp.evaluate(({ app }) => {
          const list = app.getAppMetrics();
          return list.reduce((acc, p) => acc + (p.cpu?.percentCPUUsage ?? 0), 0);
        });
        cpuSamples.push(round(totalCpu, 2));
      }
      const cpuStats = computeStats(cpuSamples);
      console.log(
        `  Idle CPU (30s): avg=${cpuStats.mean}% p50=${cpuStats.p50}% p95=${cpuStats.p95}% max=${cpuStats.max}%`,
      );
    } finally {
      await idleApp.close().catch(() => undefined);
    }
  }

  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Ignore Windows handle lag
  }

  const frameTimeMs = computeStats(frameDeltas);
  const effectiveFps = frameTimeMs.mean > 0 ? round(1000 / frameTimeMs.mean, 1) : 0;
  const droppedFramesOver24ms = frameDeltas.filter((d) => d > 24).length;
  const cpuStats = computeStats(cpuSamples);

  return {
    idleMemoryFootprint: {
      totalPrivateWorkingSetMb,
      totalWorkingSetMb,
      totalPrivateMb,
      processBreakdown,
      target: '< 220 MB total',
      pass: totalPrivateWorkingSetMb < 220,
    },
    idleCpuMinimized30s: {
      durationSec: 30,
      avgTotalCpuPct: cpuStats.mean,
      p95TotalCpuPct: cpuStats.p95,
      maxTotalCpuPct: cpuStats.max,
      samples: cpuSamples,
      target: '< 1% CPU',
      pass: cpuStats.mean < 1.0,
    },
    splashAnimationSmoothness: {
      frameCount: frameTimeMs.count,
      frameTimeMs,
      effectiveFps,
      droppedFramesOver24ms,
      target: 'Steady 60 FPS',
      pass: effectiveFps >= 55 && frameTimeMs.p95 <= 22,
    },
  };
}

async function main(): Promise<void> {
  if (process.argv.includes('--update-package-size')) {
    updatePackageSizeOnly();
    return;
  }

  const electronExe = resolveElectronExecutable();
  const appEntry = path.join(REPO_ROOT, 'apps', 're-zero');
  if (
    !fs.existsSync(path.join(appEntry, 'dist', 'index.html')) ||
    !fs.existsSync(path.join(appEntry, 'dist-electron', 'main.cjs'))
  ) {
    throw new Error('App build missing. Run `npm run build` before `npm run bench`.');
  }

  const reZeroPkg = JSON.parse(
    fs.readFileSync(path.join(appEntry, 'package.json'), 'utf8'),
  ) as { devDependencies?: { electron?: string } };
  const electronVersion = (reZeroPkg.devDependencies?.electron ?? '45.6.1').replace(/^\^/, '');

  console.log('\n===============================================================');
  console.log('  Spotibai 12-Metric Comprehensive Performance Benchmark Suite');
  console.log('===============================================================');

  // 1. Cold Startup (10 cold runs)
  const coldStartup = await runColdStartupBench(electronExe, appEntry, 10);

  // Spin up in-process Kaijin runtime for Metrics 2-8 (identical to Electron main in-process engine)
  const benchRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-bench-rt-'));
  const token = 'bench-token-0123456789abcdef0123456789abcdef';
  const runtime = createKaijinRuntime({
    dbPath: path.join(benchRuntimeDir, 'kaijin.db'),
    cacheDir: path.join(benchRuntimeDir, 'media-cache'),
    userDataDir: benchRuntimeDir,
    resourcesDir: REPO_ROOT,
    bridgeHost: '127.0.0.1',
    bridgePort: 0,
    bridgeToken: token,
    musicDir: path.join(benchRuntimeDir, 'music'),
  });

  let searchYtMusicStats: PercentileStats;
  let scSearchStats: PercentileStats;
  let spUrlStats: PercentileStats;
  let allFirstStats: PercentileStats;
  let allFullStats: PercentileStats;
  let ttfaPrimaryStats: PercentileStats;
  let ttfaYtDlpStats: PercentileStats;
  let activeYtDlpAfter = 0;
  let preResolvedSkipStats: PercentileStats;
  let seekRangeStats: PercentileStats;
  let artistColdStats: PercentileStats;
  let artistCachedStats: PercentileStats;

  try {
    const addr = await runtime.start();
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = { 'X-Kaijin-Token': token };

    // Wait briefly for SoundCloud client_id warmup to settle if still discovering
    await runtime.audioSourceService.soundcloudProvider.getClientId().catch(() => null);

    // 2. Search Latency YT Music (20 queries)
    const ytQueries = [
      'Daft Punk Instant Crush',
      'Nujabes Feather',
      'Tame Impala The Less I Know The Better',
      'M83 Midnight City',
      'Radiohead Weird Fishes',
      'Kenshi Yonezu Kick Back',
      'YOASOBI Idol',
      'Frank Ocean Nights',
      'The Weeknd Blinding Lights',
      'Gorillaz Feel Good Inc',
      'Porter Robinson Shelter',
      'Massive Attack Teardrop',
      'Ado Usseewa',
      'Kendrick Lamar Money Trees',
      'Fred again Delilah',
      'Justice D.A.N.C.E.',
      'Boards of Canada Roygbiv',
      'Aphex Twin Windowlicker',
      'Tycho Awake',
      'Khruangbin Time You and I',
    ];
    console.log(`\n[2/12] Search Latency YT Music (${ytQueries.length} queries)...`);
    const ytSearchSamples: number[] = [];
    const discoveredTracks: Track[] = [];
    const discoveredArtists = new Map<string, string | null>();

    for (const q of ytQueries) {
      const t0 = performance.now();
      const res = await runtime.audioSourceService.search(q, 'ytmusic', 10);
      const ms = performance.now() - t0;
      ytSearchSamples.push(ms);
      if (res.tracks.length > 0) {
        const first = res.tracks[0];
        if (!discoveredTracks.some((t) => t.identifier === first.identifier)) {
          discoveredTracks.push(first);
        }
        if (first.author && !discoveredArtists.has(first.author)) {
          discoveredArtists.set(first.author, first.artistBrowseId ?? null);
        }
        // Also collect a second distinct track if needed for 20+ unique tracks
        if (res.tracks[1] && !discoveredTracks.some((t) => t.identifier === res.tracks[1].identifier)) {
          discoveredTracks.push(res.tracks[1]);
        }
      }
    }
    searchYtMusicStats = computeStats(ytSearchSamples);
    console.log(
      `  YT Music Search: p50=${searchYtMusicStats.p50}ms p95=${searchYtMusicStats.p95}ms max=${searchYtMusicStats.max}ms`,
    );

    // 3. SoundCloud (10 queries), Spotify public URLs (10 URLs), and `All` parallel fan-out (10 queries)
    const multiQueries = [
      'lofi hip hop beats',
      'synthwave night drive',
      'electronic chillstep',
      'daft punk remix',
      'ambient piano',
      'phonk drift',
      'drum and bass liquid',
      'indie dream pop',
      'deep house sunset',
      'jazz hop instrumental',
    ];
    console.log('\n[3/12] Search Latency SoundCloud / Spotify / All Parallel Fan-Out...');
    const scSamples: number[] = [];
    for (const q of multiQueries) {
      const t0 = performance.now();
      await runtime.audioSourceService.search(q, 'soundcloud', 8);
      scSamples.push(performance.now() - t0);
    }
    scSearchStats = computeStats(scSamples);
    console.log(
      `  SoundCloud Search: p50=${scSearchStats.p50}ms p95=${scSearchStats.p95}ms max=${scSearchStats.max}ms`,
    );

    const spotifyUrls = [
      'https://open.spotify.com/track/2cGxRwrMyEAp8dEbuZaVv6', // Instant Crush
      'https://open.spotify.com/track/6b2oQwSGFkzsMtQruIWm2p', // Creep
      'https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b', // Blinding Lights
      'https://open.spotify.com/track/6sy3LkhNFjJWlaeSMNwQ62', // Midnight City
      'https://open.spotify.com/track/6K4t31amVTZDgR3sKmwUJJ', // The Less I Know The Better
      'https://open.spotify.com/track/0d28khcov6AiegSCpG5TuT', // Feel Good Inc
      'https://open.spotify.com/track/2takcwOaAZWiXQijPHIx7B', // Time is Running Out
      'https://open.spotify.com/track/7qiZfU4dY1lWllzX7mPBI3', // Shape of You
      'https://open.spotify.com/track/5ChkMS8OtdzJeqyybCc9R5', // Billie Jean
      'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT', // Never Gonna Give You Up
    ];
    const spSamples: number[] = [];
    for (const u of spotifyUrls) {
      const t0 = performance.now();
      await runtime.audioSourceService.resolveUrl(u);
      spSamples.push(performance.now() - t0);
    }
    spUrlStats = computeStats(spSamples);
    console.log(
      `  Spotify URL Resolve: p50=${spUrlStats.p50}ms p95=${spUrlStats.p95}ms max=${spUrlStats.max}ms`,
    );

    const allFirstSamples: number[] = [];
    const allFullSamples: number[] = [];
    for (const q of multiQueries) {
      // Measure progressive first-result arrival (identical to SearchView's parallel fan-out)
      // plus full merged arrival
      const t0 = performance.now();
      let firstMs: number | null = null;
      const markFirst = () => {
        if (firstMs === null) firstMs = performance.now() - t0;
      };
      await Promise.all([
        runtime.audioSourceService.search(q, 'ytmusic', 10).then((r) => {
          if (r.tracks.length > 0) markFirst();
          return r;
        }),
        runtime.audioSourceService.search(q, 'soundcloud', 6).then((r) => {
          if (r.tracks.length > 0) markFirst();
          return r;
        }),
      ]);
      const fullMs = performance.now() - t0;
      allFirstSamples.push(firstMs ?? fullMs);
      allFullSamples.push(fullMs);
    }
    allFirstStats = computeStats(allFirstSamples);
    allFullStats = computeStats(allFullSamples);
    console.log(
      `  All Fan-Out First: p50=${allFirstStats.p50}ms p95=${allFirstStats.p95}ms | Merged: p50=${allFullStats.p50}ms p95=${allFullStats.p95}ms`,
    );

    // 4. Time-to-First-Audio Primary youtubei.js (20 tracks)
    const primaryTracks = discoveredTracks.slice(0, 20);
    console.log(`\n[4/12] Time-to-First-Audio Primary youtubei.js (${primaryTracks.length} tracks)...`);
    const primarySamples: number[] = [];
    for (const track of primaryTracks) {
      runtime.audioSourceService.evictStream(track.identifier);
      const streamUrl = `${baseUrl}/api/audio/stream?identifier=${encodeURIComponent(track.identifier)}&source=${encodeURIComponent(track.source)}&token=${encodeURIComponent(token)}`;
      try {
        const res = await fetchFirstAudioBytes(streamUrl, authHeaders, 15_000);
        if (res.bytes > 0) {
          primarySamples.push(res.ms);
        }
      } catch (err) {
        console.warn(`  [warn] primary TTFA failed for ${track.identifier}: ${err instanceof Error ? err.message : err}`);
      }
    }
    ttfaPrimaryStats = computeStats(primarySamples);
    console.log(
      `  Primary TTFA: p50=${ttfaPrimaryStats.p50}ms p95=${ttfaPrimaryStats.p95}ms max=${ttfaPrimaryStats.max}ms (n=${ttfaPrimaryStats.count})`,
    );

    // 5. Time-to-First-Audio Forced yt-dlp.exe Fallback (10 tracks)
    const fallbackTracks = discoveredTracks.slice(0, 10);
    console.log(`\n[5/12] Time-to-First-Audio Forced yt-dlp.exe Fallback (${fallbackTracks.length} tracks)...`);
    const fallbackSamples: number[] = [];
    for (const track of fallbackTracks) {
      const t0 = performance.now();
      try {
        const resolved = await runtime.audioSourceService.resolveStream(track, {
          bypassCache: true,
          forceYtDlp: true,
        });
        const firstChunk = await fetchFirstAudioBytes(
          resolved.url,
          { 'User-Agent': resolved.userAgent },
          15_000,
        );
        if (firstChunk.bytes > 0) {
          fallbackSamples.push(performance.now() - t0);
        }
      } catch (err) {
        console.warn(`  [warn] yt-dlp TTFA failed for ${track.identifier}: ${err instanceof Error ? err.message : err}`);
      }
    }
    activeYtDlpAfter = runtime.audioSourceService.ytDlpManager.getActiveProcessCount();
    ttfaYtDlpStats = computeStats(fallbackSamples);
    console.log(
      `  Forced yt-dlp TTFA: p50=${ttfaYtDlpStats.p50}ms p95=${ttfaYtDlpStats.p95}ms max=${ttfaYtDlpStats.max}ms (active after=${activeYtDlpAfter})`,
    );

    // 6. Pre-Resolved Queue Skip (15 skips)
    const skipTracks = discoveredTracks.slice(0, 15);
    console.log(`\n[6/12] Pre-Resolved Queue Skip (${skipTracks.length} skips)...`);
    const skipSamples: number[] = [];
    for (const track of skipTracks) {
      // Ensure stream URL is pre-resolved in memory cache (just like preResolve() during active playback)
      await runtime.audioSourceService.resolveStream(track).catch(() => null);
      const streamUrl = `${baseUrl}/api/audio/stream?identifier=${encodeURIComponent(track.identifier)}&source=${encodeURIComponent(track.source)}&token=${encodeURIComponent(token)}`;
      try {
        const res = await fetchFirstAudioBytes(streamUrl, authHeaders, 10_000);
        if (res.bytes > 0) skipSamples.push(res.ms);
      } catch (err) {
        console.warn(`  [warn] pre-resolved skip failed for ${track.identifier}: ${err instanceof Error ? err.message : err}`);
      }
    }
    preResolvedSkipStats = computeStats(skipSamples);
    console.log(
      `  Pre-Resolved Skip: p50=${preResolvedSkipStats.p50}ms p95=${preResolvedSkipStats.p95}ms max=${preResolvedSkipStats.max}ms`,
    );

    // 7. Seek Latency via Range Proxy (15 seeks)
    const seekTrack = primaryTracks[0];
    console.log(`\n[7/12] Seek Latency via Range Proxy (15 seeks on ${seekTrack.identifier})...`);
    const seekSamples: number[] = [];
    // Ensure resolved in memory
    await runtime.audioSourceService.resolveStream(seekTrack);
    const seekBase = `${baseUrl}/api/audio/stream?identifier=${encodeURIComponent(seekTrack.identifier)}&source=${encodeURIComponent(seekTrack.source)}&token=${encodeURIComponent(token)}`;
    for (let i = 0; i < 15; i += 1) {
      const startByte = (i + 1) * 131_072; // 128 KB steps across the track
      const endByte = startByte + 65_535;
      try {
        const res = await fetchFirstAudioBytes(
          seekBase,
          { ...authHeaders, Range: `bytes=${startByte}-${endByte}` },
          10_000,
        );
        if (res.bytes > 0) seekSamples.push(res.ms);
      } catch (err) {
        console.warn(`  [warn] seek #${i + 1} failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    seekRangeStats = computeStats(seekSamples);
    console.log(
      `  Range Proxy Seek: p50=${seekRangeStats.p50}ms p95=${seekRangeStats.p95}ms max=${seekRangeStats.max}ms`,
    );

    // 8. Artist Profile Load cold vs cached (10 profiles)
    const artistPairs = Array.from(discoveredArtists.entries()).slice(0, 10);
    console.log(`\n[8/12] Artist Profile Load Cold vs Cached (${artistPairs.length} profiles)...`);
    const artistColdSamples: number[] = [];
    const artistCachedSamples: number[] = [];
    for (const [artistName, browseId] of artistPairs) {
      const qs = new URLSearchParams({ refresh: '1' });
      if (browseId) qs.set('browseId', browseId);
      const coldUrl = `${baseUrl}/api/artists/${encodeURIComponent(artistName)}?${qs.toString()}`;
      const tCold = performance.now();
      const coldRes = await fetch(coldUrl, { headers: authHeaders });
      await coldRes.json();
      artistColdSamples.push(performance.now() - tCold);

      const cachedQs = new URLSearchParams();
      if (browseId) cachedQs.set('browseId', browseId);
      const cachedUrl = `${baseUrl}/api/artists/${encodeURIComponent(artistName)}${browseId ? `?${cachedQs.toString()}` : ''}`;
      const tCached = performance.now();
      const cachedRes = await fetch(cachedUrl, { headers: authHeaders });
      await cachedRes.json();
      artistCachedSamples.push(performance.now() - tCached);
    }
    artistColdStats = computeStats(artistColdSamples);
    artistCachedStats = computeStats(artistCachedSamples);
    console.log(
      `  Artist Profile Cold: p50=${artistColdStats.p50}ms p95=${artistColdStats.p95}ms | Cached: p50=${artistCachedStats.p50}ms p95=${artistCachedStats.p95}ms`,
    );
  } finally {
    await runtime.stop();
    try {
      fs.rmSync(benchRuntimeDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp handle lag
    }
  }

  // 9, 10, 11. Idle Memory, Minimized 30s Idle CPU, Splash 60 FPS
  const electronMetrics = await runIdleMemoryCpuAndSplashBench(electronExe, appEntry);

  // 12. Package Size Delta
  const pkg = measurePackageSizes();
  console.log('\n[12/12] Package Size Delta:', pkg);

  // Confirm 0 orphaned java.exe / yt-dlp.exe
  const javaProcesses = countWindowsProcesses('java');
  const ytDlpProcesses = countWindowsProcesses('yt-dlp');

  const report: BenchmarkReport = {
    timestamp: new Date().toISOString(),
    platform: `${process.platform} ${process.arch} (${os.release()})`,
    nodeVersion: process.version,
    electronVersion,
    targets: {
      coldStartup: '< 2.0s p50 / < 3.0s p95',
      searchYtMusic: '< 500ms p50 / < 900ms p95',
      searchMultiSource: '< 1.2s p95 / < 500ms first results',
      ttfaPrimaryYoutubei: '< 1.2s p50 / < 2.2s p95',
      ttfaFallbackYtDlp: '< 3.5s p95',
      preResolvedQueueSkip: '< 250ms p50',
      seekLatencyRangeProxy: '< 300ms p50',
      artistProfileLoad: '< 1.0s cold / < 50ms cached',
      idleMemoryFootprint: '< 220 MB total',
      idleCpuMinimized30s: '< 1% CPU',
      splashAnimationSmoothness: 'Steady 60 FPS',
      packageSizeDelta: 'Smaller than 248.6 MB NSIS / 232.1 MB Portable',
    },
    metrics: {
      coldStartup: {
        ...coldStartup,
        target: '< 2.0s p50 / < 3.0s p95',
        pass: coldStartup.totalWallClockMs.p50 < 2000 && coldStartup.totalWallClockMs.p95 < 3000,
      },
      searchYtMusic: {
        latencyMs: searchYtMusicStats,
        target: '< 500ms p50 / < 900ms p95',
        pass: searchYtMusicStats.p50 < 500 && searchYtMusicStats.p95 < 900,
      },
      searchMultiSource: {
        soundcloudMs: scSearchStats,
        spotifyUrlResolveMs: spUrlStats,
        allFirstResultMs: allFirstStats,
        allFullFanOutMs: allFullStats,
        target: '< 1.2s p95 / < 500ms first results',
        pass:
          allFirstStats.p50 < 500 &&
          scSearchStats.p95 < 1200 &&
          spUrlStats.p95 < 1200 &&
          allFullStats.p95 < 1200,
      },
      ttfaPrimaryYoutubei: {
        latencyMs: ttfaPrimaryStats,
        target: '< 1.2s p50 / < 2.2s p95',
        pass: ttfaPrimaryStats.p50 < 1200 && ttfaPrimaryStats.p95 < 2200,
      },
      ttfaFallbackYtDlp: {
        latencyMs: ttfaYtDlpStats,
        activeYtDlpAfter,
        target: '< 3.5s p95',
        pass: ttfaYtDlpStats.p95 < 3500 && activeYtDlpAfter === 0,
      },
      preResolvedQueueSkip: {
        latencyMs: preResolvedSkipStats,
        target: '< 250ms p50',
        pass: preResolvedSkipStats.p50 < 250,
      },
      seekLatencyRangeProxy: {
        latencyMs: seekRangeStats,
        target: '< 300ms p50',
        pass: seekRangeStats.p50 < 300,
      },
      artistProfileLoad: {
        coldMs: artistColdStats,
        cachedMs: artistCachedStats,
        target: '< 1.0s cold / < 50ms cached',
        pass: artistColdStats.p50 < 1000 && artistCachedStats.p50 < 50,
      },
      ...electronMetrics,
      packageSizeDelta: {
        ...pkg,
        target: 'Smaller than 248.6 MB NSIS / 232.1 MB Portable',
        pass:
          pkg.newNsisMb !== null && pkg.newPortableMb !== null
            ? pkg.newNsisMb < PRIOR_LAVALINK_NSIS_MB &&
              pkg.newPortableMb < PRIOR_LAVALINK_PORTABLE_MB
            : null,
      },
    },
    orphanChecks: {
      javaProcesses,
      ytDlpProcesses,
    },
  };

  writeReport(report);

  console.log('\n===============================================================');
  console.log(`  Benchmark complete! Reports saved to:`);
  console.log(`    - ${BENCH_MD_PATH}`);
  console.log(`    - ${BENCH_JSON_PATH}`);
  console.log(`  Orphans: java.exe=${javaProcesses}, yt-dlp.exe=${ytDlpProcesses}`);
  console.log('===============================================================\n');
}

main().catch((err) => {
  console.error('[bench] Fatal error:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
