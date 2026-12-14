import React, { useEffect, useState } from 'react';
import { getResourceTelemetry, type ResourceTelemetrySnapshot } from '@/lib/devResourceMonitor';

/**
 * Development-only live resource counter overlay (toggle with Ctrl+Shift+D).
 * Displays JS heap, active event listeners, active rAF loops, and live AudioNodes.
 */
export const DevResourceOverlay: React.FC = () => {
  const [visible, setVisible] = useState(false);
  const [stats, setStats] = useState<ResourceTelemetrySnapshot>(() => getResourceTelemetry());

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        setVisible((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!import.meta.env.DEV || !visible) return;
    setStats(getResourceTelemetry());
    const id = window.setInterval(() => {
      setStats(getResourceTelemetry());
    }, 500);
    return () => window.clearInterval(id);
  }, [visible]);

  if (!import.meta.env.DEV || !visible) return null;

  const heapMb = (stats.jsHeapUsedBytes / (1024 * 1024)).toFixed(1);

  return (
    <div
      role="status"
      aria-label="Dev resource counters"
      className="fixed right-4 bottom-24 z-50 rounded-xl border border-white/15 bg-black/80 px-3 py-2 font-mono text-[11px] text-white/90 shadow-xl backdrop-blur-md"
    >
      <div className="mb-1 flex items-center justify-between gap-4 border-b border-white/10 pb-1 text-[10px] font-semibold text-cyan-400">
        <span>DEV TELEMETRY</span>
        <span className="opacity-60">Ctrl+Shift+D</span>
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 tabular-nums">
        <span className="text-white/60">JS Heap:</span>
        <span className="text-right">{heapMb} MB</span>
        <span className="text-white/60">Listeners:</span>
        <span className="text-right">{stats.activeListeners}</span>
        <span className="text-white/60">rAF Loops:</span>
        <span className="text-right">{stats.activeRafLoops}</span>
        <span className="text-white/60">AudioNodes:</span>
        <span className="text-right">{stats.liveAudioNodes}</span>
      </div>
    </div>
  );
};
