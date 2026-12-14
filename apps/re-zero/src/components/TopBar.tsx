import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Command,
  Copy,
  Loader2,
  Minus,
  PictureInPicture2,
  RefreshCw,
  Settings,
  Square,
  X,
} from 'lucide-react';
import { useConnectionStore } from '@/store/useConnectionStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useUiStore } from '@/store/useUiStore';

export const TopBar: React.FC = () => {
  const historyIndex = useUiStore((s) => s.historyIndex);
  const historyLength = useUiStore((s) => s.history.length);
  const goBack = useUiStore((s) => s.goBack);
  const goForward = useUiStore((s) => s.goForward);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const activePopover = useUiStore((s) => s.activePopover);
  const togglePopover = useUiStore((s) => s.togglePopover);
  const setActivePopover = useUiStore((s) => s.setActivePopover);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const setIsMiniMode = useUiStore((s) => s.setIsMiniMode);
  const backendStatus = useUiStore((s) => s.backendStatus);

  const status = useConnectionStore((s) => s.status);
  const lastError = useConnectionStore((s) => s.lastError);
  const bridgeSettings = useConnectionStore((s) => s.bridgeSettings);
  const connectBridge = useConnectionStore((s) => s.connectBridge);

  const pingMs = usePlayerStore((s) => s.player.pingMs);

  const [isMaximized, setIsMaximized] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex < historyLength - 1;
  const enginePopoverOpen = activePopover === 'engine';

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    if (window.reZero?.windowControls) {
      void window.reZero.windowControls.isMaximized().then(setIsMaximized);
      cleanup = window.reZero.windowControls.onMaximizedChange(setIsMaximized);
    }
    return () => cleanup?.();
  }, []);

  useEffect(() => {
    if (!enginePopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setActivePopover(null);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [enginePopoverOpen, setActivePopover]);

  const lavalinkOnline = Boolean(bridgeSettings?.lavalinkConnected);
  const statusDotClass =
    status === 'connected' && lavalinkOnline
      ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.55)]'
      : status === 'connecting' || status === 'connected'
        ? 'bg-amber-400 animate-pulse'
        : 'bg-rose-500';

  const statusLabel = (() => {
    if (status === 'unauthorized') return 'Auth Required';
    if (status === 'disconnected') return 'Audio Engine Offline';
    if (status === 'connecting') return 'Connecting…';
    if (lavalinkOnline) return 'Audio Ready';
    return 'Lavalink Starting…';
  })();

  const handleRestartEngine = async () => {
    setRestarting(true);
    try {
      if (window.reZero?.backend?.restart) {
        await window.reZero.backend.restart();
      }
      await connectBridge();
    } finally {
      setRestarting(false);
    }
  };

  const handleEnterMiniMode = async () => {
    if (window.reZero?.windowControls?.setMiniMode) {
      await window.reZero.windowControls.setMiniMode(true);
    } else {
      setIsMiniMode(true);
    }
  };

  const showBackendPill = Boolean(
    backendStatus &&
      (backendStatus.stage === 'starting-lavalink' ||
        backendStatus.stage === 'connecting' ||
        backendStatus.stage === 'verifying' ||
        backendStatus.stage === 'retrying' ||
        backendStatus.stage === 'failed'),
  );
  const isBackendFailed = backendStatus?.stage === 'failed';

  return (
    <header className="app-drag flex h-11 shrink-0 items-center justify-between gap-2 px-0.5 select-none">
      {/* Left draggable area + Command Palette trigger + Compact Engine Boot Pill */}
      <div className="flex min-w-0 flex-1 items-center gap-2 h-full">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          title="Command Palette (Ctrl+K)"
          className="app-no-drag rz-pill hidden md:flex h-9 shrink-0 items-center gap-2 rounded-full px-3 text-[12px] font-medium text-[#6E6E73] transition hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white"
        >
          <Command size={13} />
          <span>Quick Jump…</span>
          <kbd className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[10px] font-semibold dark:bg-white/[0.1]">
            Ctrl K
          </kbd>
        </button>

        <AnimatePresence>
          {showBackendPill && backendStatus && (
            <motion.div
              key={backendStatus.stage}
              initial={{ opacity: 0, x: -6, scale: 0.96 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={{ opacity: 0, x: -6, scale: 0.96 }}
              transition={{ duration: 0.16 }}
              title={backendStatus.reason || backendStatus.message}
              className={`app-no-drag rz-pill flex h-8 max-w-[290px] items-center gap-1.5 rounded-full px-3 text-[11.5px] font-medium ${
                isBackendFailed
                  ? 'ring-1 ring-amber-500/45 text-amber-700 dark:text-amber-300'
                  : 'text-[#6E6E73] dark:text-[#C8C8D0]'
              }`}
            >
              {isBackendFailed ? (
                <AlertTriangle size={12} className="shrink-0 text-amber-500" />
              ) : (
                <Loader2 size={12} className="shrink-0 animate-spin text-cyan-500" />
              )}
              <span className="truncate">{backendStatus.message}</span>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Right-aligned floating frosted pills */}
      <div className="app-no-drag flex items-center gap-2">
        {/* Back / Forward pill */}
        <div className="rz-pill flex h-9 items-center rounded-full p-1">
          <button
            type="button"
            disabled={!canGoBack}
            onClick={goBack}
            title="Back (Alt+Left)"
            aria-label="Go back"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[#111111] transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-30 dark:text-[#F5F5F7] dark:hover:bg-white/[0.08]"
          >
            <ChevronLeft size={16} strokeWidth={2.1} />
          </button>
          <button
            type="button"
            disabled={!canGoForward}
            onClick={goForward}
            title="Forward (Alt+Right)"
            aria-label="Go forward"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[#111111] transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-30 dark:text-[#F5F5F7] dark:hover:bg-white/[0.08]"
          >
            <ChevronRight size={16} strokeWidth={2.1} />
          </button>
        </div>

        {/* Local Audio Engine & Lavalink Status Pill */}
        <div ref={popoverRef} className="relative">
          <button
            type="button"
            onClick={() => togglePopover('engine')}
            className="rz-pill flex h-9 max-w-[220px] items-center gap-2 rounded-full px-3.5 text-[12.5px] font-medium text-[#111111] transition hover:brightness-[0.98] dark:text-[#F5F5F7] dark:hover:brightness-110"
          >
            <span className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass}`} />
            <span className="truncate">{statusLabel}</span>
            <ChevronDown
              size={14}
              className={`shrink-0 text-[#6E6E73] transition-transform duration-150 dark:text-[#98989F] ${
                enginePopoverOpen ? 'rotate-180' : ''
              }`}
            />
          </button>

          <AnimatePresence>
            {enginePopoverOpen && (
              <motion.div
                initial={{ opacity: 0, scale: 0.96, y: -6 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: -6 }}
                transition={{ type: 'spring', stiffness: 440, damping: 32 }}
                className="rz-panel rz-popover absolute right-0 top-[calc(100%+8px)] z-50 w-[300px] origin-top-right overflow-hidden rounded-2xl p-3.5 text-[#111111] dark:text-[#F5F5F7]"
              >
                <div className="flex items-center justify-between gap-2 pb-3 border-b border-black/[0.06] dark:border-white/[0.08]">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`h-2 w-2 rounded-full ${statusDotClass}`} />
                      <span className="text-[13px] font-semibold truncate">
                        Local Audio Engine
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-[#6E6E73] dark:text-[#98989F] truncate">
                      {status === 'connected'
                        ? lavalinkOnline
                          ? `Lavalink v4 online (127.0.0.1:${bridgeSettings?.lavalinkPort ?? 2333})`
                          : 'Bridge online • Lavalink connecting…'
                        : lastError ?? 'Connecting to local backend…'}
                    </p>
                  </div>

                  {status === 'connected' && lavalinkOnline && (
                    <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      {pingMs > 0 ? `${pingMs} ms` : 'Live'}
                    </span>
                  )}
                </div>

                <div className="pt-3 flex flex-col gap-2">
                  <button
                    type="button"
                    disabled={restarting}
                    onClick={() => void handleRestartEngine()}
                    className="flex items-center justify-center gap-1.5 rounded-xl bg-[#111111] px-3 py-2 text-[12.5px] font-medium text-white transition hover:opacity-90 disabled:opacity-50 dark:bg-[#F5F5F7] dark:text-[#111111]"
                  >
                    <RefreshCw size={13} className={restarting ? 'animate-spin' : ''} />
                    {restarting ? 'Restarting…' : 'Reconnect Audio Engine'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActivePopover(null);
                      pushRoute({ view: 'settings' });
                    }}
                    className="flex items-center justify-center gap-1.5 rounded-xl bg-black/[0.05] px-3 py-2 text-[12.5px] font-medium hover:bg-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.12] transition"
                  >
                    <Settings size={14} />
                    Open Audio Settings
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Custom Frameless Window Controls Pill */}
        <div className="rz-pill flex h-9 items-center rounded-full p-1 gap-0.5">
          <button
            type="button"
            onClick={() => void handleEnterMiniMode()}
            title="Mini-Player (Ctrl+Shift+M)"
            aria-label="Enter mini player"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.09] dark:hover:text-white"
          >
            <PictureInPicture2 size={13} strokeWidth={2.1} />
          </button>
          <button
            type="button"
            onClick={() => void window.reZero?.windowControls.minimize()}
            title="Minimize"
            aria-label="Minimize window"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.09] dark:hover:text-white"
          >
            <Minus size={14} strokeWidth={2.2} />
          </button>
          <button
            type="button"
            onClick={() => void window.reZero?.windowControls.toggleMaximize()}
            title={isMaximized ? 'Restore' : 'Maximize'}
            aria-label={isMaximized ? 'Restore window' : 'Maximize window'}
            className="flex h-7 w-7 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.09] dark:hover:text-white"
          >
            {isMaximized ? (
              <Copy size={12} strokeWidth={2.2} />
            ) : (
              <Square size={12} strokeWidth={2.2} />
            )}
          </button>
          <button
            type="button"
            onClick={() => void window.reZero?.windowControls.close()}
            title="Close"
            aria-label="Close window"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-rose-500 hover:text-white dark:text-[#98989F] dark:hover:bg-rose-500 dark:hover:text-white"
          >
            <X size={14} strokeWidth={2.2} />
          </button>
        </div>
      </div>
    </header>
  );
};
