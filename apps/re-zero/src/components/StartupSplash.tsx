import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Loader2,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import { BrandMark } from '@/components/BrandMark';
import { usePrefersReducedMotion } from '@/components/LiquidMorph';
import { useUiStore, type BackendBootStatus } from '@/store/useUiStore';

function describeErrorCode(
  code: BackendBootStatus['code'],
  reason?: string | null,
): string {
  if (reason && reason.trim().length > 0) {
    return reason.trim();
  }
  switch (code) {
    case 'JRE_MISSING':
      return 'Bundled Java 21 runtime is missing. Run "npm run setup" or reinstall Spotibai.';
    case 'JAR_MISSING':
      return 'Bundled Lavalink server JAR is missing. Run "npm run setup" to restore it.';
    case 'PORT_IN_USE':
      return 'Local audio port is already in use by another process.';
    case 'TIMEOUT':
      return 'Local Lavalink server took too long to verify readiness.';
    case 'SPAWN_ERROR':
      return 'Could not launch the bundled local audio server process.';
    default:
      return 'Unable to start and verify the local Lavalink audio engine.';
  }
}

const STEPS = [
  { id: 'starting-lavalink', label: 'Starting', fullLabel: 'Starting Lavalink' },
  { id: 'connecting', label: 'Connecting', fullLabel: 'Connecting' },
  { id: 'verifying', label: 'Verifying', fullLabel: 'Verifying audio engine' },
  { id: 'connected', label: 'Ready', fullLabel: 'Ready' },
] as const;

function getStepIndex(stage: BackendBootStatus['stage']): number {
  switch (stage) {
    case 'starting-lavalink':
      return 0;
    case 'connecting':
    case 'retrying':
      return 1;
    case 'verifying':
      return 2;
    case 'connected':
      return 3;
    case 'failed':
      return 1;
  }
}

/**
 * Compact, frameless, transparent Startup Splash card rendered inside the dedicated
 * Electron splash BrowserWindow (420x300 compact, expanding to 420x440 for logs).
 */
export const StartupSplash: React.FC = () => {
  const backendStatus = useUiStore((s) => s.backendStatus);
  const setBackendStatus = useUiStore((s) => s.setBackendStatus);
  const prefersReducedMotion = usePrefersReducedMotion();

  const [retrying, setRetrying] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const logsScrollRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const stage: BackendBootStatus['stage'] = backendStatus?.stage ?? 'starting-lavalink';
  const isConnected = stage === 'connected';
  const isFailed = stage === 'failed';
  const activeStepIdx = isConnected ? 3 : getStepIndex(stage);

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

  // Auto-scroll log viewer to latest lines when expanded or updated
  useEffect(() => {
    if (logsOpen && logsScrollRef.current) {
      logsScrollRef.current.scrollTop = logsScrollRef.current.scrollHeight;
    }
  }, [logsOpen, logs]);

  // Collapse log expansion smoothly if a retry succeeds
  useEffect(() => {
    if (isConnected && logsOpen) {
      setLogsOpen(false);
      void window.reZero?.splash?.setExpanded(false);
    }
  }, [isConnected, logsOpen]);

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
      stage: 'starting-lavalink',
      message: 'Restarting local Lavalink audio server…',
    });
    try {
      const next = await window.reZero.backend.restart();
      setBackendStatus(next);
      if (next.stage === 'failed' && logsOpen) {
        await refreshLogs();
      }
    } catch {
      setBackendStatus({
        stage: 'failed',
        message: 'Retry failed',
        code: 'SPAWN_ERROR',
      });
      if (logsOpen) {
        await refreshLogs();
      }
    } finally {
      setRetrying(false);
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
      // Ignore clipboard permission errors
    }
  };

  const handleAbort = () => {
    void window.reZero?.splash?.abort();
  };

  const statusText = (() => {
    if (isConnected) {
      return backendStatus?.lavalinkVersion
        ? `Lavalink v${backendStatus.lavalinkVersion} ready`
        : 'Audio engine ready';
    }
    if (isFailed) {
      return `Startup failed${backendStatus?.code ? ` · ${backendStatus.code}` : ''}`;
    }
    if (stage === 'verifying') {
      return backendStatus?.message || 'Verifying audio engine…';
    }
    if (stage === 'retrying' && backendStatus?.attempt && backendStatus?.maxAttempts) {
      return `Retrying Lavalink (${backendStatus.attempt}/${backendStatus.maxAttempts})…`;
    }
    return backendStatus?.message || 'Starting local Lavalink audio server…';
  })();

  return (
    <div
      role="status"
      aria-live="polite"
      className="app-drag relative flex h-screen w-screen items-center justify-center bg-transparent p-3 select-none"
    >
      <div className="rz-splash-card relative flex h-full w-full flex-col overflow-hidden rounded-[24px] px-6 py-5 text-center">
        {/* Soft ambient theme-synced liquid glow aura behind the logo */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
          <div
            className={`absolute -top-14 left-1/2 h-40 w-64 -translate-x-1/2 rounded-full blur-3xl transition-opacity duration-500 ${
              isFailed
                ? 'bg-rose-500/20 dark:bg-rose-500/22'
                : isConnected
                  ? 'bg-emerald-500/22 dark:bg-emerald-400/20'
                  : 'bg-cyan-500/18 dark:bg-cyan-400/18'
            } ${!prefersReducedMotion && !isFailed && !isConnected ? 'rz-splash-aura' : ''}`}
          />
          <div
            className="absolute -bottom-16 -right-10 h-32 w-44 rounded-full bg-indigo-500/12 blur-3xl dark:bg-indigo-400/14"
          />
        </div>

        {/* Subtle abort close button */}
        <button
          type="button"
          onClick={handleAbort}
          title="Cancel & Quit"
          aria-label="Cancel launch and quit Spotibai"
          className="app-no-drag absolute top-3.5 right-3.5 z-20 flex h-7 w-7 items-center justify-center rounded-full text-[#6E6E73] transition-colors hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
        >
          <X size={14} strokeWidth={2.2} />
        </button>

        {/* Header: compact horizontal layout on failure so error + actions fit cleanly, centered hero on normal boot */}
        {isFailed ? (
          <div className="relative z-10 flex items-center gap-3 pr-7 text-left">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-rose-500/10 ring-1 ring-rose-500/20">
              <BrandMark size={32} />
            </div>
            <div className="min-w-0">
              <h1 className="text-[16px] font-bold leading-tight tracking-tight text-[#111111] dark:text-[#F5F5F7]">
                Spotibai
              </h1>
              <p className="mt-0.5 flex items-center gap-1.5 text-[11.5px] font-medium text-rose-600 dark:text-rose-400">
                <AlertTriangle size={12} className="shrink-0" />
                <span className="truncate">{statusText}</span>
              </p>
            </div>
          </div>
        ) : (
          <div className="relative z-10 flex flex-1 flex-col items-center justify-center pt-1">
            <div className="relative flex h-16 w-16 items-center justify-center">
              {!isConnected && !prefersReducedMotion && (
                <span className="absolute inset-0 rounded-full bg-cyan-500/15 animate-ping" />
              )}
              <div className="relative flex h-14 w-14 items-center justify-center rounded-2xl bg-black/[0.04] ring-1 ring-black/[0.06] shadow-inner dark:bg-white/[0.06] dark:ring-white/[0.1]">
                <BrandMark size={40} />
              </div>
            </div>

            <h1 className="mt-3 text-[19px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
              Spotibai
            </h1>
            <p className="mt-0.5 text-[11.5px] font-medium text-[#6E6E73] dark:text-[#98989F]">
              Local Audio Engine
            </p>
          </div>
        )}

        {/* 4-Step Lavalink Readiness Stepper */}
        <div className={`relative z-10 w-full ${isFailed ? 'mt-3' : 'mt-4'}`}>
          <div className="grid grid-cols-4 gap-1.5">
            {STEPS.map((step, idx) => {
              const done = isConnected || idx < activeStepIdx;
              const current = !isConnected && idx === activeStepIdx;
              return (
                <div
                  key={step.id}
                  title={step.fullLabel}
                  className="flex flex-col items-center gap-1"
                >
                  <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.1]">
                    <div
                      className={`h-full w-full origin-left rounded-full transition-transform duration-300 ease-out ${
                        isFailed && current
                          ? 'bg-rose-500'
                          : done
                            ? 'bg-emerald-500'
                            : current
                              ? 'bg-cyan-500'
                              : 'bg-transparent'
                      }`}
                      style={{
                        transform: `scaleX(${done || current ? 1 : 0})`,
                      }}
                    />
                    {current && !isFailed && !prefersReducedMotion && (
                      <div className="rz-buffer-sweep" />
                    )}
                  </div>
                  <span
                    className={`text-[10px] font-semibold tracking-tight ${
                      isFailed && current
                        ? 'text-rose-600 dark:text-rose-400'
                        : done
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : current
                            ? 'text-[#111111] dark:text-[#F5F5F7]'
                            : 'text-[#8E8E96] dark:text-[#71717A]'
                    }`}
                  >
                    {step.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Normal boot live status pill */}
        {!isFailed && (
          <div className="relative z-10 mt-3.5 flex min-h-[32px] w-full items-center justify-center gap-2 rounded-full bg-black/[0.045] px-3.5 py-1.5 text-[11.5px] font-medium text-[#111111] dark:bg-white/[0.07] dark:text-[#F5F5F7]">
            {isConnected ? (
              <CheckCircle2 size={13} className="shrink-0 text-emerald-500" />
            ) : (
              <Loader2 size={13} className="shrink-0 animate-spin text-cyan-500" />
            )}
            <span className="truncate">{statusText}</span>
          </div>
        )}

        {/* Failure Diagnostics + Retry + Expandable Logs */}
        {isFailed && (
          <div className="app-no-drag relative z-10 mt-3 flex min-h-0 flex-1 flex-col gap-2.5 text-left">
            <div className="rounded-xl border border-rose-500/20 bg-rose-500/[0.07] px-3 py-2.5">
              <p className="line-clamp-3 text-[11.5px] leading-snug text-rose-700 dark:text-rose-300">
                {describeErrorCode(backendStatus?.code ?? null, backendStatus?.reason)}
              </p>
            </div>

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => void handleToggleLogs()}
                aria-expanded={logsOpen}
                className="inline-flex items-center gap-1.5 rounded-xl bg-black/[0.055] px-3 py-1.5 text-[11.5px] font-semibold text-[#111111] transition-colors hover:bg-black/[0.1] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
              >
                <Terminal size={12} />
                <span>{logsOpen ? 'Hide Logs' : 'View Logs'}</span>
                <ChevronDown
                  size={12}
                  className={`transition-transform duration-200 ${logsOpen ? 'rotate-180' : ''}`}
                />
              </button>

              <button
                type="button"
                disabled={retrying}
                onClick={() => void handleRetry()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#111111] px-3.5 py-1.5 text-[11.5px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:bg-[#F5F5F7] dark:text-[#111111]"
              >
                <RefreshCw size={12} className={retrying ? 'animate-spin' : ''} />
                <span>{retrying ? 'Retrying…' : 'Retry'}</span>
              </button>
            </div>

            {logsOpen && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-black/10 bg-[#111114] dark:border-white/[0.1]">
                <div className="flex items-center justify-between border-b border-white/[0.07] px-2.5 py-1.5">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[#98989F]">
                    spotibai-backend.log ({logs.length})
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void refreshLogs()}
                      disabled={logsLoading}
                      title="Refresh logs"
                      className="rounded-md px-1.5 py-0.5 text-[10px] font-medium text-[#A1A1AA] hover:bg-white/10 hover:text-white disabled:opacity-40"
                    >
                      Refresh
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCopyLogs()}
                      disabled={logs.length === 0}
                      title="Copy logs"
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-[#A1A1AA] hover:bg-white/10 hover:text-white disabled:opacity-40"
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
                    <p className="text-[#8E8E96]">Loading backend logs…</p>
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
            )}
          </div>
        )}
      </div>
    </div>
  );
};
