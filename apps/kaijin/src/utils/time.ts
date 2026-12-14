/**
 * Formats a duration in milliseconds as mm:ss or hh:mm:ss.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

/**
 * Formats a compact human-readable duration (e.g. "2h 14m" or "18m 30s").
 */
export function formatHumanDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (parts.length === 0 || (days === 0 && hours === 0 && seconds > 0)) {
    parts.push(`${seconds}s`);
  }
  return parts.join(' ');
}

/**
 * Parses a timestamp string into milliseconds.
 * Accepts:
 *   - "90" / "90s" (seconds)
 *   - "1:30" (mm:ss)
 *   - "1:02:30" (hh:mm:ss)
 *   - "1h2m30s" / "2m15s"
 * Returns null if invalid.
 */
export function parseTimeToMs(input: string): number | null {
  const raw = input.trim().toLowerCase();
  if (!raw) return null;

  // Colon format: mm:ss or hh:mm:ss
  if (raw.includes(':')) {
    const parts = raw.split(':');
    if (parts.length < 2 || parts.length > 3) return null;
    const nums = parts.map((p) => Number(p));
    if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 2) {
      const [m, s] = nums;
      return Math.round((m * 60 + s) * 1000);
    }
    const [h, m, s] = nums;
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }

  // Pure numeric seconds
  if (/^\d+(\.\d+)?$/.test(raw)) {
    return Math.round(Number(raw) * 1000);
  }

  // Unit format e.g. 1h2m30s
  const unitRegex = /(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/;
  const match = unitRegex.exec(raw);
  if (match && (match[1] || match[2] || match[3])) {
    const h = match[1] ? Number(match[1]) : 0;
    const m = match[2] ? Number(match[2]) : 0;
    const s = match[3] ? Number(match[3]) : 0;
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }

  return null;
}

/**
 * Builds a clean monochrome Unicode progress bar (e.g. ━━━━●────────).
 */
export function renderProgressBar(positionMs: number, durationMs: number, width = 13): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return '─'.repeat(width);
  }
  const ratio = Math.max(0, Math.min(1, positionMs / durationMs));
  const knobIndex = Math.min(width - 1, Math.round(ratio * (width - 1)));
  let bar = '';
  for (let i = 0; i < width; i += 1) {
    if (i < knobIndex) {
      bar += '━';
    } else if (i === knobIndex) {
      bar += '●';
    } else {
      bar += '─';
    }
  }
  return bar;
}
