import { useEffect, useRef } from 'react';
import { useUiStore } from '../store/useUiStore.js';

/**
 * Pure exponential-decay lerp step for unit-testing inertial horizontal glide.
 * Snaps cleanly to target when within 0.5px.
 */
export function computeNextScrollStep(
  current: number,
  target: number,
  dtMs: number,
  stiffness = 12,
): { next: number; done: boolean } {
  const diff = target - current;
  if (Math.abs(diff) <= 0.5) {
    return { next: target, done: true };
  }
  const dtSec = Math.min(0.05, Math.max(0.001, dtMs / 1000));
  const alpha = 1 - Math.exp(-dtSec * stiffness);
  const next = current + diff * alpha;
  if (Math.abs(target - next) <= 0.5) {
    return { next: target, done: true };
  }
  return { next, done: false };
}

/**
 * Damped inertial requestAnimationFrame horizontal scroll for desktop mousewheels
 * over horizontal carousels, while passing through native precision trackpad gestures
 * untouched. Automatically cancels rAF when idle, unmounted, or in Low-Power Mode.
 */
export function useSmoothHorizontalScroll(
  ref: React.RefObject<HTMLDivElement | null>,
): { glideBy: (deltaPx: number) => void } {
  const isLowPowerMode = useUiStore((s) => s.isLowPowerMode);
  const lowPowerRef = useRef(isLowPowerMode);
  lowPowerRef.current = isLowPowerMode;

  const targetRef = useRef<number>(0);
  const currentRef = useRef<number>(0);
  const rafRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number>(0);
  const activeRef = useRef<boolean>(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const stopAnimation = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      activeRef.current = false;
      el.style.willChange = '';
    };

    const tick = (now: number) => {
      if (!activeRef.current || lowPowerRef.current) {
        stopAnimation();
        return;
      }

      const dtMs = lastTimeRef.current > 0 ? now - lastTimeRef.current : 16.67;
      lastTimeRef.current = now;

      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      targetRef.current = Math.max(0, Math.min(maxScroll, targetRef.current));

      const { next, done } = computeNextScrollStep(currentRef.current, targetRef.current, dtMs);
      currentRef.current = next;
      el.scrollLeft = next;

      if (done) {
        stopAnimation();
        return;
      }

      rafRef.current = window.requestAnimationFrame(tick);
    };

    const startGlide = (deltaPx: number) => {
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      if (maxScroll <= 1) return;

      if (lowPowerRef.current) {
        el.scrollLeft = Math.max(0, Math.min(maxScroll, el.scrollLeft + deltaPx));
        return;
      }

      if (!activeRef.current) {
        currentRef.current = el.scrollLeft;
        targetRef.current = el.scrollLeft;
        lastTimeRef.current = 0;
        activeRef.current = true;
        el.style.willChange = 'scroll-position';
      }

      targetRef.current = Math.max(0, Math.min(maxScroll, targetRef.current + deltaPx));
      if (rafRef.current === null) {
        rafRef.current = window.requestAnimationFrame(tick);
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 2) return;

      // Native precision trackpad horizontal gesture -> pass through untouched
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        stopAnimation();
        e.stopPropagation();
        return;
      }

      // Vertical mousewheel over horizontal row -> damped horizontal glide
      if (Math.abs(e.deltaY) > 0 && !e.ctrlKey) {
        const maxScroll = el.scrollWidth - el.clientWidth;
        const canScrollRight = el.scrollLeft < maxScroll - 2;
        const canScrollLeft = el.scrollLeft > 2;
        if ((e.deltaY > 0 && canScrollRight) || (e.deltaY < 0 && canScrollLeft)) {
          e.preventDefault();
          e.stopPropagation();

          let deltaPx = e.deltaY;
          if (e.deltaMode === 1) {
            deltaPx *= 32; // DOM_DELTA_LINE
          } else if (e.deltaMode === 2) {
            deltaPx *= el.clientWidth * 0.85; // DOM_DELTA_PAGE
          }
          startGlide(deltaPx * 1.15);
        }
      }
    };

    const onPointerDown = () => {
      if (activeRef.current) stopAnimation();
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('pointerdown', onPointerDown, { passive: true });
    return () => {
      stopAnimation();
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onPointerDown);
    };
  }, [ref]);

  useEffect(() => {
    if (isLowPowerMode && rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      activeRef.current = false;
      if (ref.current) ref.current.style.willChange = '';
    }
  }, [isLowPowerMode, ref]);

  const glideBy = (deltaPx: number) => {
    const el = ref.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    if (maxScroll <= 1) return;

    if (lowPowerRef.current) {
      el.scrollLeft = Math.max(0, Math.min(maxScroll, el.scrollLeft + deltaPx));
      return;
    }

    if (!activeRef.current) {
      currentRef.current = el.scrollLeft;
      targetRef.current = el.scrollLeft;
      lastTimeRef.current = 0;
      activeRef.current = true;
      el.style.willChange = 'scroll-position';
    }
    targetRef.current = Math.max(0, Math.min(maxScroll, targetRef.current + deltaPx));
    if (rafRef.current === null) {
      const step = (now: number) => {
        if (!activeRef.current || lowPowerRef.current) {
          rafRef.current = null;
          activeRef.current = false;
          el.style.willChange = '';
          return;
        }
        const dtMs = lastTimeRef.current > 0 ? now - lastTimeRef.current : 16.67;
        lastTimeRef.current = now;
        const { next, done } = computeNextScrollStep(currentRef.current, targetRef.current, dtMs);
        currentRef.current = next;
        el.scrollLeft = next;
        if (done) {
          rafRef.current = null;
          activeRef.current = false;
          el.style.willChange = '';
          return;
        }
        rafRef.current = window.requestAnimationFrame(step);
      };
      rafRef.current = window.requestAnimationFrame(step);
    }
  };

  return { glideBy };
}
