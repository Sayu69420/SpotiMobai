export interface SeekPointerResult {
  ratio: number;
  xPx: number;
  timeMs: number;
}

/**
 * Computes a clamped [0, 1] seek ratio, local pixel offset, and target timestamp
 * in milliseconds from a pointer X coordinate relative to a seek surface bounding rect.
 */
export function computeSeekFromPointer(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  durationMs: number,
): SeekPointerResult {
  if (
    !Number.isFinite(rectWidth) ||
    rectWidth <= 0 ||
    !Number.isFinite(clientX) ||
    !Number.isFinite(rectLeft)
  ) {
    return { ratio: 0, xPx: 0, timeMs: 0 };
  }

  const clampedX = Math.max(0, Math.min(rectWidth, clientX - rectLeft));
  const ratio = Math.max(0, Math.min(1, clampedX / rectWidth));
  const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const timeMs = safeDuration > 0 ? Math.round(ratio * safeDuration) : 0;

  return {
    ratio,
    xPx: clampedX,
    timeMs,
  };
}
