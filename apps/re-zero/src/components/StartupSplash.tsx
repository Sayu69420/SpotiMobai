import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  RefreshCw,
  Terminal,
  WifiOff,
  X,
} from 'lucide-react';
import { BrandMark } from '@/components/BrandMark';
import { usePrefersReducedMotion } from '@/components/LiquidMorph';
import { useUiStore, type BackendBootStatus } from '@/store/useUiStore';

const ROTATING_TIPS: readonly string[] = [
  'Tip: Press Ctrl+K anytime to quick jump & queue tracks',
  'Tip: Right-click any song to queue or add to a playlist',
  'Tip: Paste any YouTube, Spotify, or SoundCloud link to play',
  'Tip: Press Ctrl+Shift+M to switch into the floating Mini Player',
  'Tip: Tune the 15-band EQ and room reverb from the bottom dock',
];

function describeEngineError(
  stage: BackendBootStatus['stage'],
  code: BackendBootStatus['code'],
  reason?: string | null,
): string {
  if (reason && reason.trim().length > 0) {
    return reason.trim();
  }
  if (stage === 'offline' || code === 'OFFLINE') {
    return 'No internet connection detected. Retry when back online, or open offline to play your local library.';
  }
  switch (code) {
    case 'DB_ERROR':
      return 'Could not open the local library database. Check folder permissions and retry.';
    case 'PORT_BIND_ERROR':
      return 'Could not bind the local loopback audio proxy port. Retry to pick a fresh port.';
    case 'YTDLP_MISSING':
      return 'Fallback audio binary (yt-dlp.exe) was not found. Online playback may be limited.';
    case 'ENGINE_INIT_ERROR':
      return 'Audio engine failed to initialize. Inspect details or retry launch.';
    default:
      return 'Unable to start the local audio engine. Retry or open offline to browse local tracks.';
  }
}

function getStageLabel(status: BackendBootStatus | null): string {
  if (!status) return 'Initializing audio engine…';
  if (status.message && status.message.trim().length > 0) {
    return status.message.trim();
  }
  switch (status.stage) {
    case 'initializing-engine':
      return 'Initializing audio engine…';
    case 'loading-library':
      return 'Loading library…';
    case 'restoring-session':
      return 'Restoring session…';
    case 'ready':
      return 'Ready';
    case 'offline':
      return 'Offline mode';
    case 'failed':
      return 'Startup failed';
  }
}

function getStageProgress(status: BackendBootStatus | null): number {
  if (!status) return 0.18;
  if (typeof status.progress === 'number' && Number.isFinite(status.progress)) {
    return Math.max(0.08, Math.min(1, status.progress));
  }
  switch (status.stage) {
    case 'initializing-engine':
      return 0.34;
    case 'loading-library':
      return 0.66;
    case 'restoring-session':
      return 0.88;
    case 'ready':
      return 1;
    case 'offline':
    case 'failed':
      return 1;
  }
}

/**
 * Compact vertical frameless transparent Startup Splash rendered inside the
 * dedicated Electron splash BrowserWindow (300x350 compact, expanding to 300x460 for details/logs).
 */
export const StartupSplash: React.FC = () => {
  const backendStatus = useUiStore((s) => s.backendStatus);
  const setBackendStatus = useUiStore((s) => s.setBackendStatus);
  const prefersReducedMotion = usePrefersReducedMotion();

  const [retrying, setRetrying] = useState(false);
  const [openingOffline, setOpeningOffline] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const [tipIndex, setTipIndex] = useState(() => Math.floor(Math.random() * ROTATING_TIPS.length));

  const logsScrollRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const stage: BackendBootStatus['stage'] = backendStatus?.stage ?? 'initializing-engine';
  const isReady = stage === 'ready';
  const isOffline = stage === 'offline';
  const isFailed = stage === 'failed';
  const isInteractiveError = isOffline || isFailed;
  const progress = getStageProgress(backendStatus);
  const statusLabel = getStageLabel(backendStatus);

  // Rotate startup tip caption gently during normal boot
  useEffect(() => {
    if (prefersReducedMotion || isInteractiveError || isReady) return;
    const timer = window.setInterval(() => {
      setTipIndex((i) => (i + 1) % ROTATING_TIPS.length);
    }, 4200);
    return () => window.clearInterval(timer);
  }, [prefersReducedMotion, isInteractiveError, isReady]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const refreshLogs = useCallback(async () => {
    if (!window.reZero?.backend?.getLogs) return;
    setLogsLoading(true);
    try {
      const lines = await window.reZero.backend.getLogs();
      setLogs(Array.isArray(lines) ? lines : []);
    } catch {
      setLogs([]);
    } finally {
      setLogsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (logsOpen && logsScrollRef.current) {
      logsScrollRef.current.scrollTop = logsScrollRef.current.scrollHeight;
    }
  }, [logsOpen, logs]);

  useEffect(() => {
    if (isReady && logsOpen) {
      setLogsOpen(false);
      void window.reZero?.splash?.setExpanded(false);
    }
  }, [isReady, logsOpen]);

  const handleToggleLogs = async () => {
    const next = !logsOpen;
    setLogsOpen(next);
    void window.reZero?.splash?.setExpanded(next);
    if (next) {
      await refreshLogs();
    }
  };

  const handleRetry = async () => {
    if (!window.reZero?.backend?.restart || retrying) return;
    setRetrying(true);
    setBackendStatus({
      stage: 'initializing-engine',
      message: 'Initializing audio engine…',
      progress: 0.2,
    });
    try {
      const next = await window.reZero.backend.restart();
      setBackendStatus(next);
      if ((next.stage === 'failed' || next.stage === 'offline') && logsOpen) {
        await refreshLogs();
      }
    } catch {
      setBackendStatus({
        stage: 'failed',
        message: 'Startup failed',
        progress: 1,
        code: 'ENGINE_INIT_ERROR',
      });
      if (logsOpen) {
        await refreshLogs();
      }
    } finally {
      setRetrying(false);
    }
  };

  const handleOpenOffline = async () => {
    if (openingOffline) return;
    setOpeningOffline(true);
    try {
      await window.reZero?.splash?.openOffline();
    } finally {
      setOpeningOffline(false);
    }
  };

  const handleCopyLogs = async () => {
    if (logs.length === 0) return;
    try {
      await navigator.clipboard.writeText(logs.join('\n'));
      setCopiedLogs(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedLogs(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // Ignore clipboard restrictions
    }
  };

  const handleAbort = () => {
    void window.reZero?.splash?.abort();
  };

  const checks = backendStatus?.checks;

  return (
    <div
      role="status"
      aria-live="polite"
      className="app-drag group/splash relative flex h-screen w-screen items-center justify-center bg-transparent p-3 select-none"
    >
      <div className="rz-splash-card relative flex h-full w-full flex-col overflow-hidden rounded-[18px] px-5 py-5 text-center">
        {/* Hover-revealed subtle top-right abort button */}
        <button
          type="button"
          onClick={handleAbort}
          title="Cancel & Quit"
          aria-label="Cancel launch and quit SpotiMobai"
          className={`app-no-drag absolute top-2.5 right-2.5 z-20 flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[#6E6E73] transition-[opacity,background-color,color] duration-150 hover:bg-black/[0.08] hover:text-[#111111] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 dark:text-[#9898A2] dark:hover:bg-white/[0.1] dark:hover:text-white dark:focus-visible:ring-white/35 ${
            isInteractiveError
              ? 'opacity-80 hover:opacity-100'
              : 'opacity-0 group-hover/splash:opacity-100'
          }`}
        >
          <X size={13} strokeWidth={2.2} />
        </button>

        {!isInteractiveError ? (
          /* ==================== NORMAL COMPACT BOOT (300x350) ==================== */
          <div className="relative z-10 flex min-h-0 flex-1 flex-col items-center justify-between pt-6 pb-1">
            {/* Centered Logo with 60 FPS GPU-only Liquid-Pulse Halo */}
            <div className="flex flex-col items-center">
              <div className="relative flex h-[92px] w-[92px] items-center justify-center">
                {/* Ambient liquid-pulse halo (GPU transform + opacity only) */}
                <span
                  aria-hidden="true"
                  className={`pointer-events-none absolute -inset-2 rounded-full ${
                    isReady
                      ? 'bg-[radial-gradient(circle,rgba(16,185,129,0.28)_0%,rgba(16,185,129,0)_70%)]'
                      : 'bg-[radial-gradient(circle,rgba(99,102,241,0.26)_0%,rgba(56,189,248,0.12)_45%,rgba(56,189,248,0)_72%)]'
                  } ${!prefersReducedMotion && !isReady ? 'rz-splash-halo' : 'opacity-70'}`}
                />
                {/* Expanding concentric pulse ring */}
                {!prefersReducedMotion && !isReady && (
                  <span
                    aria-hidden="true"
                    className="rz-splash-ring pointer-events-none absolute inset-2.5 rounded-[20px] border border-black/[0.1] dark:border-white/[0.18]"
                  />
                )}
                {/* Crisp logo housing */}
                <div className="relative flex h-[68px] w-[68px] items-center justify-center rounded-[18px] bg-black/[0.04] ring-1 ring-black/[0.08] dark:bg-white/[0.055] dark:ring-white/[0.11]">
                  <BrandMark size={54} className="rounded-[13px]" />
                </div>
              </div>

              <h1 className="mt-3.5 text-[18px] font-bold tracking-[-0.02em] text-[#111111] dark:text-[#F5F5F7]">
                SpotiMobai
              </h1>
            </div>

            {/* Single-line live status + sleek minimal GPU scaleX progress bar */}
            <div className="flex w-full flex-col items-center gap-2.5 px-2">
              <p className="max-w-full truncate text-[12px] font-medium text-[#3A3A40] dark:text-[#D4D4DC]">
                {statusLabel}
              </p>

              <div
                aria-hidden="true"
                className="relative h-[3px] w-full max-w-[176px] overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.1]"
              >
                <div
                  className={`h-full w-full origin-left rounded-full transition-transform duration-300 ease-out ${
                    isReady
                      ? 'bg-emerald-500'
                      : 'bg-[#111111] dark:bg-[#F5F5F7]'
                  }`}
                  style={{ transform: `scaleX(${progress.toFixed(3)})` }}
                />
                {!isReady && !prefersReducedMotion && (
                  <span className="rz-splash-sheen pointer-events-none absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-white/45 to-transparent dark:via-white/35" />
                )}
              </div>
            </div>

            {/* Understated rotating startup tip caption */}
            <div className="flex min-h-[34px] w-full items-end justify-center px-1">
              <AnimatePresence mode="wait" initial={false}>
                <motion.p
                  key={tipIndex}
                  initial={prefersReducedMotion ? false : { opacity: 0, y: 3 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={prefersReducedMotion ? undefined : { opacity: 0, y: -3 }}
                  transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                  className="text-balance text-[11px] leading-[1.45] font-medium text-[#5A5A60] dark:text-[#9898A2]"
                >
                  {ROTATING_TIPS[tipIndex]}
                </motion.p>
              </AnimatePresence>
            </div>
          </div>
        ) : (
          /* ==================== OFFLINE / FAILURE STATE (300x350 -> 300x460) ==================== */
          <div className="app-no-drag relative z-10 flex min-h-0 flex-1 flex-col text-left">
            {/* Compact Brand + Status Header */}
            <div className="flex items-center gap-3 pr-6">
              <div
                className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-[14px] ring-1 ${
                  isOffline
                    ? 'bg-amber-500/10 ring-amber-500/25'
                    : 'bg-rose-500/10 ring-rose-500/25'
                }`}
              >
                <BrandMark size={32} className="rounded-[9px]" />
              </div>
              <div className="min-w-0">
                <h1 className="text-[15.5px] font-bold leading-tight tracking-[-0.02em] text-[#111111] dark:text-[#F5F5F7]">
                  SpotiMobai
                </h1>
                <p
                  className={`mt-0.5 flex items-center gap-1.5 text-[11.5px] font-semibold ${
                    isOffline
                      ? 'text-amber-700 dark:text-amber-300'
                      : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {isOffline ? (
                    <WifiOff size={12} className="shrink-0" />
                  ) : (
                    <AlertTriangle size={12} className="shrink-0" />
                  )}
                  <span className="truncate">{isOffline ? 'Offline mode' : statusLabel}</span>
                </p>
              </div>
            </div>

            {/* Readable Problem & Recovery Notice */}
            <div
              className={`mt-3.5 rounded-xl border px-3 py-2.5 ${
                isOffline
                  ? 'border-amber-500/20 bg-amber-500/[0.07]'
                  : 'border-rose-500/20 bg-rose-500/[0.07]'
              }`}
            >
              <p
                className={`text-[11.5px] leading-[1.48] ${
                  isOffline
                    ? 'text-amber-900 dark:text-amber-200'
                    : 'text-rose-800 dark:text-rose-200'
                }`}
              >
                {describeEngineError(stage, backendStatus?.code ?? null, backendStatus?.reason)}
              </p>
            </div>

            {/* Primary Actions: Retry + Open Offline */}
            <div className="mt-3.5 grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={retrying}
                onClick={() => void handleRetry()}
                className="inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#111111] px-3 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50 dark:bg-[#F5F5F7] dark:text-[#111111]"
              >
                <RefreshCw size={12} className={retrying ? 'animate-spin' : ''} />
                <span>{retrying ? 'Retrying…' : 'Retry'}</span>
              </button>

              <button
                type="button"
                disabled={openingOffline}
                onClick={() => void handleOpenOffline()}
                className="inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-black/[0.09] bg-black/[0.045] px-3 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.09] disabled:opacity-50 dark:border-white/[0.11] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
              >
                <WifiOff size={12} />
                <span>{openingOffline ? 'Opening…' : 'Open Offline'}</span>
              </button>
            </div>

            {/* Expandable Details / Logs Toggle */}
            <button
              type="button"
              onClick={() => void handleToggleLogs()}
              aria-expanded={logsOpen}
              className="mt-2.5 flex h-8 w-full cursor-pointer items-center justify-between rounded-xl bg-black/[0.04] px-3 text-[11.5px] font-semibold text-[#424248] transition hover:bg-black/[0.08] hover:text-[#111111] dark:bg-white/[0.05] dark:text-[#B4B4BC] dark:hover:bg-white/[0.1] dark:hover:text-white"
            >
              <span className="inline-flex items-center gap-1.5">
                <Terminal size={12} />
                <span>{logsOpen ? 'Hide Details & Logs' : 'Details / Logs'}</span>
              </span>
              <ChevronDown
                size={13}
                className={`transition-transform duration-200 ${logsOpen ? 'rotate-180' : ''}`}
              />
            </button>

            {/* Expanded Diagnostic Checks & Secret-Redacted Logs (300x460) */}
            {logsOpen && (
              <div className="mt-2.5 flex min-h-0 flex-1 flex-col gap-2">
                {checks && (
                  <div className="grid grid-cols-4 gap-1 text-center text-[10px] font-semibold">
                    {[
                      { label: 'Library', ok: checks.dbReady },
                      { label: 'Engine', ok: checks.innertubeReady },
                      { label: 'yt-dlp', ok: checks.ytDlpReady },
                      { label: 'Proxy', ok: checks.proxyReady },
                    ].map((item) => (
                      <span
                        key={item.label}
                        className={`inline-flex items-center justify-center gap-1 rounded-lg px-1.5 py-1 ${
                          item.ok
                            ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            : 'bg-black/[0.05] text-[#5A5A60] dark:bg-white/[0.07] dark:text-[#A1A1AA]'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            item.ok ? 'bg-emerald-500' : 'bg-amber-400'
                          }`}
                        />
                        {item.label}
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-black/10 bg-[#101013] dark:border-white/[0.09]">
                  <div className="flex items-center justify-between border-b border-white/[0.07] px-2.5 py-1.5">
                    <span className="font-mono text-[10px] font-semibold text-[#9898A2]">
                      startup.log ({logs.length})
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void refreshLogs()}
                        disabled={logsLoading}
                        className="cursor-pointer rounded-md px-1.5 py-0.5 text-[10px] font-medium text-[#A1A1AA] hover:bg-white/10 hover:text-white disabled:opacity-40"
                      >
                        Refresh
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCopyLogs()}
                        disabled={logs.length === 0}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-[#A1A1AA] hover:bg-white/10 hover:text-white disabled:opacity-40"
                      >
                        {copiedLogs ? <Check size={10} /> : <Copy size={10} />}
                        {copiedLogs ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  </div>
                  <div
                    ref={logsScrollRef}
                    className="rz-scroll flex-1 overflow-y-auto px-2.5 py-2 font-mono text-[10px] leading-relaxed text-[#D4D4D8]"
                  >
                    {logsLoading && logs.length === 0 ? (
                      <p className="text-[#8E8E96]">Loading startup logs…</p>
                    ) : logs.length === 0 ? (
                      <p className="text-[#8E8E96]">No startup logs captured yet.</p>
                    ) : (
                      logs.map((line, idx) => (
                        <div key={idx} className="break-all whitespace-pre-wrap py-[1px]">
                          {line}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
