export interface SpringWheelOptions {
  stiffness?: number;
  damping?: number;
  min: number;
  max: number;
}

export interface SpringWheelStepResult {
  value: number;
  velocity: number;
  settled: boolean;
}

/**
 * Normalizes mouse-wheel and horizontal trackpad scroll deltas into a unified signed
 * pixel-equivalent delta where:
 * - Scrolling RIGHT (`deltaX > 0`) increases the value (positive)
 * - Scrolling LEFT (`deltaX < 0`) decreases the value (negative)
 * - Mouse wheel down (`deltaY > 0`) increases the value (positive, matching horizontal scroll right)
 * - Mouse wheel up (`deltaY < 0`) decreases the value (negative)
 */
export function mapWheelInputDelta(
  deltaX: number,
  deltaY: number,
  deltaMode: number = 0,
): number {
  const modeScale = deltaMode === 1 ? 16 : deltaMode === 2 ? 120 : 1;
  const dx = (Number.isFinite(deltaX) ? deltaX : 0) * modeScale;
  const dy = (Number.isFinite(deltaY) ? deltaY : 0) * modeScale;

  if (Math.abs(dx) > Math.abs(dy)) {
    return dx;
  }
  return dy;
}

/**
 * Snaps `value` cleanly to `step` within `[min, max]`, with a subtle magnetic detent
 * toward `defaultValue` when within `step * 0.35`.
 */
export function snapToStep(
  value: number,
  min: number,
  max: number,
  step: number,
  defaultValue: number,
): number {
  const safeVal = Number.isFinite(value) ? value : defaultValue;
  const clamped = Math.max(min, Math.min(max, safeVal));
  const snapped = Math.round(clamped / step) * step;
  const rounded = Math.round(snapped * 1000) / 1000;
  if (Math.abs(rounded - defaultValue) <= step * 0.35) {
    return defaultValue;
  }
  return Math.max(min, Math.min(max, rounded));
}

/**
 * Frame-rate-independent critically/lightly damped spring integrator for 60/120/240 FPS
 * tactile wheel/knob smoothing. Sub-steps large frames cleanly so physics never explodes.
 */
export function stepSpringWheel(
  current: number,
  target: number,
  velocity: number,
  dtMs: number,
  options: SpringWheelOptions,
): SpringWheelStepResult {
  const stiffness = options.stiffness ?? 260;
  const damping = options.damping ?? 30;
  const clampedTarget = Math.max(options.min, Math.min(options.max, target));
  const safeDtSec = Math.min(Math.max(dtMs, 0.5), 32) / 1000;

  // Sub-step into <= 8ms increments for numerical stability across refresh rates
  const steps = Math.max(1, Math.ceil(safeDtSec / 0.008));
  const h = safeDtSec / steps;

  let val = Number.isFinite(current) ? current : clampedTarget;
  let vel = Number.isFinite(velocity) ? velocity : 0;

  for (let i = 0; i < steps; i++) {
    const force = stiffness * (clampedTarget - val);
    const damper = -damping * vel;
    const accel = force + damper;
    vel += accel * h;
    val += vel * h;

    if (val < options.min) {
      val = options.min;
      if (vel < 0) vel = 0;
    } else if (val > options.max) {
      val = options.max;
      if (vel > 0) vel = 0;
    }
  }

  const dist = Math.abs(clampedTarget - val);
  const speed = Math.abs(vel);
  const settled = dist < 1e-4 && speed < 1e-3;

  return {
    value: settled ? clampedTarget : val,
    velocity: settled ? 0 : vel,
    settled,
  };
}
