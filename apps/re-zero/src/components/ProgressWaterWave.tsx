import React, { useEffect, useRef } from 'react';
import { usePrefersReducedMotion } from '@/components/LiquidMorph';
import { localAudioEngine } from '@/lib/localAudioEngine';
import { useUiStore } from '@/store/useUiStore';

export interface ProgressWaterWaveProps {
  /** Normalized playback progress [0..1]. */
  progress: number;
  /** Whether audio is actively playing (calms down and stops rAF when false). */
  isPlaying: boolean;
  /** Primary wave stroke/fill RGB triplet (e.g. "34, 211, 238"). */
  accentRgb: string;
  /** Dark theme flag for contrast-appropriate alpha. */
  dark: boolean;
}

/**
 * Audio-reactive fluid water wave across the filled portion of the playback progress bar.
 * - DPR capped at 2x
 * - Pauses & cancels rAF when hidden, unfocused/low-power, performanceMode, or reduced-motion
 * - Damps smoothly to a calm resting wave when paused and stops its rAF loop
 * - pointer-events-none so seeking accuracy is completely unaffected
 */
export const ProgressWaterWave: React.FC<ProgressWaterWaveProps> = ({
  progress,
  isPlaying,
  accentRgb,
  dark,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const progressRef = useRef(progress);
  const isPlayingRef = useRef(isPlaying);
  const accentRef = useRef(accentRgb);
  const darkRef = useRef(dark);

  progressRef.current = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
  isPlayingRef.current = isPlaying;
  accentRef.current = accentRgb;
  darkRef.current = dark;

  const isLowPowerMode = useUiStore((s) => s.isLowPowerMode);
  const performanceMode = useUiStore((s) => s.performanceMode);
  const prefersReducedMotion = usePrefersReducedMotion();

  const animationsDisabled = isLowPowerMode || performanceMode || prefersReducedMotion;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let dpr = Math.min(2, window.devicePixelRatio || 1);
    let rafId: number | null = null;
    let phase = 0;
    let smoothAmp = isPlayingRef.current ? 0.25 : 0;
    let lastTs = 0;
    let lastDrawTs = 0;
    let visible = true;
    let disposed = false;
    // Decorative wave: 30 FPS is visually identical to a 60/120 Hz loop and costs half the CPU.
    const MIN_FRAME_MS = 1000 / 30;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      dpr = Math.min(2, window.devicePixelRatio || 1);
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    const drawFrame = (amp: number) => {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const fillW = width * progressRef.current;
      if (fillW < 2) {
        ctx.restore();
        return;
      }

      // Clip strictly to the filled progress region
      ctx.beginPath();
      ctx.rect(0, 0, fillW, height);
      ctx.clip();

      const rgb = accentRef.current;
      const isDark = darkRef.current;

      // Wave 1 (back, broader crest)
      const baseBackY = height * 0.72;
      const ampBack = (2.2 + amp * 6.5) * (isDark ? 1 : 0.85);
      const freqBack = (Math.PI * 2) / Math.max(140, width * 0.28);

      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let x = 0; x <= fillW + 8; x += 8) {
        const y =
          baseBackY +
          Math.sin(x * freqBack + phase * 0.85) * ampBack +
          Math.cos(x * freqBack * 0.45 - phase * 0.5) * (ampBack * 0.35);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(fillW, height);
      ctx.closePath();
      ctx.fillStyle = `rgba(${rgb}, ${isDark ? 0.12 : 0.10})`;
      ctx.fill();

      // Wave 2 (front, crisper liquid crest + subtle specular rim)
      const baseFrontY = height * 0.78;
      const ampFront = (1.6 + amp * 5.2) * (isDark ? 1 : 0.85);
      const freqFront = (Math.PI * 2) / Math.max(105, width * 0.2);

      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let x = 0; x <= fillW + 6; x += 6) {
        const y =
          baseFrontY +
          Math.sin(x * freqFront - phase * 1.35 + 1.2) * ampFront +
          Math.sin(x * freqFront * 1.9 + phase * 0.7) * (ampFront * 0.25);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(fillW, height);
      ctx.closePath();

      const grad = ctx.createLinearGradient(0, baseFrontY - ampFront - 4, 0, height);
      grad.addColorStop(0, `rgba(${rgb}, ${isDark ? 0.22 : 0.18})`);
      grad.addColorStop(1, `rgba(${rgb}, ${isDark ? 0.05 : 0.04})`);
      ctx.fillStyle = grad;
      ctx.fill();

      // Subtle liquid highlight line along the front crest
      ctx.beginPath();
      for (let x = 0; x <= fillW + 6; x += 6) {
        const y =
          baseFrontY +
          Math.sin(x * freqFront - phase * 1.35 + 1.2) * ampFront +
          Math.sin(x * freqFront * 1.9 + phase * 0.7) * (ampFront * 0.25);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = `rgba(${rgb}, ${isDark ? 0.38 : 0.30})`;
      ctx.lineWidth = 1.2;
      ctx.stroke();

      ctx.restore();
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastTs = 0;
      lastDrawTs = 0;
    };

    const tick = (ts: number) => {
      rafId = null;
      if (disposed || document.hidden || animationsDisabled || !visible) {
        return;
      }
      if (lastDrawTs > 0 && ts - lastDrawTs < MIN_FRAME_MS - 1) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      lastDrawTs = ts;

      const dt = lastTs > 0 ? Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000)) : 0.016;
      lastTs = ts;

      const playing = isPlayingRef.current;
      const targetAmp = playing ? 0.16 + localAudioEngine.getAmplitude() * 0.84 : 0;
      const response = playing ? 10 : 5.5;
      smoothAmp += (targetAmp - smoothAmp) * (1 - Math.exp(-response * dt));

      const speed = 1.15 + smoothAmp * 2.1;
      phase = (phase + dt * speed) % (Math.PI * 200);

      drawFrame(smoothAmp);

      // Keep running while playing or while damping down to calm surface
      if (playing || smoothAmp > 0.008) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        smoothAmp = 0;
        drawFrame(0);
      }
    };

    const startIfNeeded = () => {
      if (disposed) return;
      if (document.hidden || animationsDisabled || !visible) {
        stopLoop();
        drawFrame(0);
        return;
      }
      if (isPlayingRef.current || smoothAmp > 0.008) {
        if (rafId === null) {
          lastTs = 0;
          lastDrawTs = 0;
          rafId = window.requestAnimationFrame(tick);
        }
      } else {
        drawFrame(0);
      }
    };

    resize();
    startIfNeeded();

    const ro = new ResizeObserver(() => {
      resize();
      if (rafId === null) {
        drawFrame(smoothAmp);
      }
    });
    ro.observe(canvas);

    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        visible = entry.isIntersecting;
        if (!visible) stopLoop();
        else startIfNeeded();
      },
      { threshold: 0 },
    );
    io.observe(canvas);

    const onVisChange = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startIfNeeded();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);

    return () => {
      disposed = true;
      stopLoop();
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [animationsDisabled, isPlaying]);

  // Redraw static resting wave when progress/theme changes while paused
  useEffect(() => {
    if (isPlaying && !animationsDisabled) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = canvas.width / dpr;
    const height = canvas.height / dpr;
    if (width <= 1 || height <= 1) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const fillW = width * Math.max(0, Math.min(1, progress));
    if (fillW >= 2) {
      ctx.beginPath();
      ctx.rect(0, 0, fillW, height);
      ctx.clip();
      const baseY = height * 0.8;
      ctx.beginPath();
      ctx.moveTo(0, height);
      ctx.lineTo(0, baseY);
      ctx.lineTo(fillW, baseY);
      ctx.lineTo(fillW, height);
      ctx.closePath();
      ctx.fillStyle = `rgba(${accentRgb}, ${dark ? 0.12 : 0.10})`;
      ctx.fill();
    }
    ctx.restore();
  }, [progress, accentRgb, dark, isPlaying, animationsDisabled]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  );
};
