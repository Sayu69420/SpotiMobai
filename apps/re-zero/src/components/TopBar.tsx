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
  WifiOff,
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
  const health = useConnectionStore((s) => s.health);
  const audioEngineStatus = useConnectionStore((s) => s.audioEngineStatus);
  const bridgeSettings = useConnectionStore((s) => s.bridgeSettings);
  const connectBridge = useConnectionStore((s) => s.connectBridge);
  const refreshAudioEngineStatus = useConnectionStore((s) => s.refreshAudioEngineStatus);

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
    void refreshAudioEngineStatus();
    const onPointerDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setActivePopover(null);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [enginePopoverOpen, setActivePopover, refreshAudioEngineStatus]);

  const audioEngine = audioEngineStatus ?? health?.audioEngine ?? backendStatus?.audioEngine ?? null;
  const engineState = audioEngine?.state ?? null;

  const isUnauthorized = status === 'unauthorized';
  const isOffline =
    status === 'disconnected' ||
    engineState === 'offline' ||
    backendStatus?.stage === 'offline' ||
    backendStatus?.stage === 'failed';
  const isFallback = !isUnauthorized && status === 'connected' && engineState === 'fallback';
  const isReady =
    !isUnauthorized &&
    !isOffline &&
    !isFallback &&
    status === 'connected' &&
    (engineState === 'ready' || Boolean(bridgeSettings?.audioEngineReady));

  const statusDotClass = isReady
    ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.55)]'
    : isFallback
      ? 'bg-amber-400 shadow-[0_0_8px_rgba(245,158,11,0.5)]'
      : status === 'connecting' || engineState === 'initializing'
        ? 'bg-amber-400 animate-pulse'
        : 'bg-rose-500';

  const statusLabel = (() => {
    if (isUnauthorized) return 'Auth Required';
    if (isFallback) return 'Fallback Active';
    if (isReady) return 'Audio Ready';
    if (status === 'connecting' || engineState === 'initializing') return 'Initializing…';
    return 'Offline';
  })();

  const handleRestartEngine = async () => {
    setRestarting(true);
    try {
      if (window.reZero?.backend?.restart) {
        await window.reZero.backend.restart();
      }
      await connectBridge();
      await refreshAudioEngineStatus();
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
      (backendStatus.stage === 'initializing-engine' ||
        backendStatus.stage === 'loading-library' ||
        backendStatus.stage === 'restoring-session' ||
        backendStatus.stage === 'offline' ||
        backendStatus.stage === 'failed'),
  );
  const isBackendWarning =
    backendStatus?.stage === 'failed' || backendStatus?.stage === 'offline';

  const proxyPort = audioEngine?.proxyPort ?? backendStatus?.proxyPort ?? bridgeSettings?.bridgePort ?? null;

  return (
    <header
      data-tauri-drag-region
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        const target = e.target as Element | null;
        if (target?.closest('button, input, a, .app-no-drag')) return;
        void window.reZero?.windowControls.startDragging?.();
      }}
      onDoubleClick={(e) => {
        const target = e.target as Element | null;
        if (target?.closest('button, input, a, .app-no-drag')) return;
        void window.reZero?.windowControls.toggleMaximize?.();
      }}
      className="app-drag flex h-11 shrink-0 items-center justify-between gap-2 px-0.5 select-none"
    >
      {/* Left draggable area + Command Palette trigger + Compact Engine Status Pill */}
      <div className="flex h-full min-w-0 flex-1 items-center gap-2">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          title="Command Palette (Ctrl+K)"
          className="app-no-drag rz-pill hidden h-9 shrink-0 cursor-pointer items-center gap-2 rounded-full px-3 text-[12px] font-medium text-[#5A5A60] transition hover:text-[#111111] dark:text-[#A1A1AA] dark:hover:text-white md:flex"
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
                isBackendWarning
                  ? 'ring-1 ring-amber-500/45 text-amber-700 dark:text-amber-300'
                  : 'text-[#5A5A60] dark:text-[#C8C8D0]'
              }`}
            >
              {backendStatus.stage === 'offline' ? (
                <WifiOff size={12} className="shrink-0 text-amber-500" />
              ) : backendStatus.stage === 'failed' ? (
                <AlertTriangle size={12} className="shrink-0 text-rose-500" />
              ) : (
                <Loader2 size={12} className="shrink-0 animate-spin text-sky-500" />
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
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[#111111] transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-30 dark:text-[#F5F5F7] dark:hover:bg-white/[0.08]"
          >
            <ChevronLeft size={16} strokeWidth={2.1} />
          </button>
          <button
            type="button"
            disabled={!canGoForward}
            onClick={goForward}
            title="Forward (Alt+Right)"
            aria-label="Go forward"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[#111111] transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-30 dark:text-[#F5F5F7] dark:hover:bg-white/[0.08]"
          >
            <ChevronRight size={16} strokeWidth={2.1} />
          </button>
        </div>

        {/* Audio Engine Status Pill */}
        <div ref={popoverRef} className="relative">
          <button
            type="button"
            onClick={() => togglePopover('engine')}
            className="rz-pill flex h-9 max-w-[220px] cursor-pointer items-center gap-2 rounded-full px-3.5 text-[12.5px] font-medium text-[#111111] transition hover:brightness-[0.98] dark:text-[#F5F5F7] dark:hover:brightness-110"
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
                className="rz-panel rz-popover absolute right-0 top-[calc(100%+8px)] z-50 w-[312px] origin-top-right overflow-hidden rounded-2xl p-3.5 text-[#111111] dark:text-[#F5F5F7]"
              >
                <div className="flex items-center justify-between gap-2 border-b border-black/[0.06] pb-3 dark:border-white/[0.08]">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass}`} />
                      <span className="truncate text-[13px] font-semibold">
                        In-Process Audio Engine
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-[11px] text-[#5A5A60] dark:text-[#A1A1AA]">
                      {isReady
                        ? `youtubei.js online${proxyPort ? ` · 127.0.0.1:${proxyPort}` : ''}`
                        : isFallback
                          ? `yt-dlp fallback active${proxyPort ? ` · 127.0.0.1:${proxyPort}` : ''}`
                          : lastError ?? 'Offline — local library available'}
                    </p>
                  </div>

                  {(isReady || isFallback) && (
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                        isReady
                          ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                          : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      {pingMs > 0 ? `${pingMs} ms` : isFallback ? 'Fallback' : 'Live'}
                    </span>
                  )}
                </div>

                {/* Live Multi-Source Status Summary */}
                {audioEngine && (
                  <div className="grid grid-cols-3 gap-1.5 border-b border-black/[0.06] py-2.5 text-[11px] dark:border-white/[0.08]">
                    <div className="rounded-xl bg-black/[0.035] px-2 py-1.5 dark:bg-white/[0.045]">
                      <p className="text-[10px] font-medium text-[#5A5A60] dark:text-[#A1A1AA]">
                        YT Music
                      </p>
                      <p className="mt-0.5 truncate font-semibold">
                        {audioEngine.innertubeReady
                          ? 'Ready'
                          : audioEngine.ytDlpReady
                            ? 'Fallback'
                            : 'Offline'}
                      </p>
                    </div>
                    <div className="rounded-xl bg-black/[0.035] px-2 py-1.5 dark:bg-white/[0.045]">
                      <p className="text-[10px] font-medium text-[#5A5A60] dark:text-[#A1A1AA]">
                        SoundCloud
                      </p>
                      <p className="mt-0.5 truncate font-semibold">
                        {audioEngine.soundcloudReady ? 'Active' : 'Fallback'}
                      </p>
                    </div>
                    <div className="rounded-xl bg-black/[0.035] px-2 py-1.5 dark:bg-white/[0.045]">
                      <p className="text-[10px] font-medium text-[#5A5A60] dark:text-[#A1A1AA]">
                        Spotify
                      </p>
                      <p className="mt-0.5 truncate font-semibold">
                        {audioEngine.spotifyMode === 'oauth' ? 'OAuth' : 'Links'}
                      </p>
                    </div>
                  </div>
                )}

                {audioEngine?.ytDlpVersion && (
                  <div className="flex items-center justify-between pt-2.5 text-[11px] text-[#5A5A60] dark:text-[#A1A1AA]">
                    <span>Fallback binary</span>
                    <span className="font-mono font-semibold text-[#111111] dark:text-[#E4E4E7]">
                      yt-dlp {audioEngine.ytDlpVersion}
                    </span>
                  </div>
                )}

                <div className="flex flex-col gap-2 pt-3">
                  <button
                    type="button"
                    disabled={restarting}
                    onClick={() => void handleRestartEngine()}
                    className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#111111] px-3 py-2 text-[12.5px] font-medium text-white transition hover:opacity-90 disabled:opacity-50 dark:bg-[#F5F5F7] dark:text-[#111111]"
                  >
                    <RefreshCw size={13} className={restarting ? 'animate-spin' : ''} />
                    {restarting ? 'Reconnecting…' : 'Reconnect Audio Engine'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActivePopover(null);
                      pushRoute({ view: 'settings', section: 'sources' });
                    }}
                    className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-black/[0.05] px-3 py-2 text-[12.5px] font-medium transition hover:bg-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.12]"
                  >
                    <Settings size={14} />
                    Manage Sources & Engine
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Custom Frameless Window Controls Pill */}
        <div className="rz-pill flex h-9 items-center gap-0.5 rounded-full p-1">
          <button
            type="button"
            onClick={() => void handleEnterMiniMode()}
            title="Mini-Player (Ctrl+Shift+M)"
            aria-label="Enter mini player"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[#5A5A60] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#A1A1AA] dark:hover:bg-white/[0.09] dark:hover:text-white"
          >
            <PictureInPicture2 size={13} strokeWidth={2.1} />
          </button>
          <button
            type="button"
            onClick={() => void window.reZero?.windowControls.minimize()}
            title="Minimize"
            aria-label="Minimize window"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[#5A5A60] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#A1A1AA] dark:hover:bg-white/[0.09] dark:hover:text-white"
          >
            <Minus size={14} strokeWidth={2.2} />
          </button>
          <button
            type="button"
            onClick={() => void window.reZero?.windowControls.toggleMaximize()}
            title={isMaximized ? 'Restore' : 'Maximize'}
            aria-label={isMaximized ? 'Restore window' : 'Maximize window'}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[#5A5A60] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#A1A1AA] dark:hover:bg-white/[0.09] dark:hover:text-white"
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
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[#5A5A60] transition hover:bg-rose-500 hover:text-white dark:text-[#A1A1AA] dark:hover:bg-rose-500 dark:hover:text-white"
          >
            <X size={14} strokeWidth={2.2} />
          </button>
        </div>
      </div>
    </header>
  );
};
