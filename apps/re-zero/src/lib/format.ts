import type { SearchSource } from '@kaijin-re-zero/shared';

export function formatTime(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    return '0:00';
  }
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const secStr = seconds.toString().padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, '0')}:${secStr}`;
  }
  return `${minutes}:${secStr}`;
}

export function formatDurationSummary(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 min';
  const totalMinutes = Math.round(ms / 60000);
  if (totalMinutes < 1) return '< 1 min';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes} min`;
  if (minutes === 0) return `${hours} hr`;
  return `${hours} hr ${minutes} min`;
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function formatSourceLabel(source: SearchSource): string {
  switch (source) {
    case 'youtube':
      return 'YouTube';
    case 'ytmusic':
      return 'YT Music';
    case 'spotify':
      return 'Spotify';
    case 'soundcloud':
      return 'SoundCloud';
    case 'bandcamp':
      return 'Bandcamp';
    case 'local':
      return 'Local';
    case 'url':
      return 'Direct';
  }
}

export function formatEqFrequency(hz: number): string {
  if (hz >= 1000) {
    const k = hz / 1000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
  }
  return `${hz}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function resolveArtworkUrl(
  rawUrl: string | null | undefined,
  bridgeUrl: string,
  bridgeToken: string,
): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();

  // Relative local artwork paths exposed by Kaijin bridge (/api/local/artwork/:fileId)
  if (trimmed.startsWith('/')) {
    const base = bridgeUrl.replace(/\/+$/, '');
    const full = new URL(`${base}${trimmed}`);
    if (bridgeToken && !full.searchParams.has('token')) {
      full.searchParams.set('token', bridgeToken);
    }
    return full.toString();
  }

  // Absolute URL pointing at the local bridge artwork endpoint
  try {
    const parsed = new URL(trimmed);
    const bridgeParsed = new URL(bridgeUrl);
    if (
      parsed.origin === bridgeParsed.origin &&
      parsed.pathname.startsWith('/api/local/artwork/') &&
      bridgeToken &&
      !parsed.searchParams.has('token')
    ) {
      parsed.searchParams.set('token', bridgeToken);
      return parsed.toString();
    }
    return trimmed;
  } catch {
    return null;
  }
}
