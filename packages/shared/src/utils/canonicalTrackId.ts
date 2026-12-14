import type { SearchSource } from '../schemas/track.js';

export type CanonicalTrackPrefix = 'yt' | 'sc' | 'sp' | 'local';

export interface ParsedCanonicalTrackId {
  prefix: CanonicalTrackPrefix | null;
  source: SearchSource | null;
  rawId: string;
  canonicalId: string;
  isLegacyYoutubeId: boolean;
}

const LEGACY_YOUTUBE_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;
const CANONICAL_PREFIX_REGEX = /^(yt|sc|sp|local):(.+)$/;

/**
 * Returns true if the input is a legacy unprefixed 11-character YouTube video ID
 * stored in earlier SQLite databases before canonical track IDs were introduced.
 */
export function isLegacyBareYoutubeId(id: string | null | undefined): boolean {
  if (!id) return false;
  return LEGACY_YOUTUBE_ID_REGEX.test(id.trim());
}

/**
 * Maps a SearchSource or short prefix to its canonical ID prefix.
 */
export function sourceToCanonicalPrefix(
  source: SearchSource | CanonicalTrackPrefix | string,
): CanonicalTrackPrefix | null {
  switch (source) {
    case 'yt':
    case 'youtube':
    case 'ytmusic':
      return 'yt';
    case 'sc':
    case 'soundcloud':
      return 'sc';
    case 'sp':
    case 'spotify':
      return 'sp';
    case 'local':
      return 'local';
    default:
      return null;
  }
}

/**
 * Formats a source + raw identifier into a canonical track ID:
 * - YouTube / YT Music -> `yt:<videoId>`
 * - SoundCloud -> `sc:<trackId>`
 * - Spotify -> `sp:<trackId>`
 * - Local -> `local:<fileIdOrPath>`
 *
 * Idempotent: if `rawId` already carries a valid canonical prefix, returns it normalized.
 */
export function toCanonicalTrackId(
  source: SearchSource | CanonicalTrackPrefix,
  rawId: string,
): string {
  const trimmed = rawId.trim();
  if (!trimmed) return '';

  const existing = CANONICAL_PREFIX_REGEX.exec(trimmed);
  if (existing) {
    return `${existing[1]}:${existing[2].trim()}`;
  }

  const prefix = sourceToCanonicalPrefix(source);
  if (!prefix) {
    return trimmed;
  }
  return `${prefix}:${trimmed}`;
}

/**
 * Parses a canonical track ID (`yt:<id>`, `sc:<id>`, `sp:<id>`, `local:<id>`)
 * with full backward compatibility for legacy bare 11-character YouTube IDs in SQLite.
 */
export function parseCanonicalTrackId(id: string): ParsedCanonicalTrackId {
  const trimmed = (id ?? '').trim();
  if (!trimmed) {
    return {
      prefix: null,
      source: null,
      rawId: '',
      canonicalId: '',
      isLegacyYoutubeId: false,
    };
  }

  const prefixed = CANONICAL_PREFIX_REGEX.exec(trimmed);
  if (prefixed) {
    const prefix = prefixed[1] as CanonicalTrackPrefix;
    const rawId = prefixed[2].trim();
    const source: SearchSource =
      prefix === 'yt'
        ? 'youtube'
        : prefix === 'sc'
          ? 'soundcloud'
          : prefix === 'sp'
            ? 'spotify'
            : 'local';
    return {
      prefix,
      source,
      rawId,
      canonicalId: `${prefix}:${rawId}`,
      isLegacyYoutubeId: false,
    };
  }

  if (LEGACY_YOUTUBE_ID_REGEX.test(trimmed)) {
    return {
      prefix: 'yt',
      source: 'youtube',
      rawId: trimmed,
      canonicalId: `yt:${trimmed}`,
      isLegacyYoutubeId: true,
    };
  }

  return {
    prefix: null,
    source: null,
    rawId: trimmed,
    canonicalId: trimmed,
    isLegacyYoutubeId: false,
  };
}

/**
 * Strips any canonical prefix (`yt:`, `sc:`, `sp:`, `local:`) and returns the raw underlying ID.
 */
export function stripCanonicalPrefix(id: string): string {
  return parseCanonicalTrackId(id).rawId;
}

/**
 * Compares two track identifiers for logical equivalence across canonical and legacy formats.
 * Example: `isSameTrackId('dQw4w9WgXcQ', 'yt:dQw4w9WgXcQ') === true`.
 */
export function isSameTrackId(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const trimA = (a ?? '').trim();
  const trimB = (b ?? '').trim();
  if (!trimA || !trimB) return false;
  if (trimA === trimB) return true;

  const parsedA = parseCanonicalTrackId(trimA);
  const parsedB = parseCanonicalTrackId(trimB);

  if (parsedA.canonicalId === parsedB.canonicalId) {
    return true;
  }

  // Handle legacy local paths (unprefixed absolute/relative path) vs `local:<path>`
  if (
    (parsedA.prefix === 'local' && parsedB.prefix === null) ||
    (parsedB.prefix === 'local' && parsedA.prefix === null)
  ) {
    return parsedA.rawId.toLowerCase() === parsedB.rawId.toLowerCase();
  }

  return false;
}

/**
 * Returns all equivalent database identifier variants for a track ID so SQLite lookups
 * match both newly written canonical IDs (`yt:abc12345678`) and legacy rows (`abc12345678`).
 */
export function getEquivalentTrackIds(id: string | null | undefined): string[] {
  const trimmed = (id ?? '').trim();
  if (!trimmed) return [];

  const parsed = parseCanonicalTrackId(trimmed);
  const variants = new Set<string>([trimmed, parsed.canonicalId]);

  if (parsed.prefix === 'yt' && LEGACY_YOUTUBE_ID_REGEX.test(parsed.rawId)) {
    variants.add(parsed.rawId);
  } else if (parsed.prefix === 'local' && parsed.rawId) {
    variants.add(parsed.rawId);
  }

  return Array.from(variants);
}
