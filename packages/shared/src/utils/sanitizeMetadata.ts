import { stripEmojis } from './stripEmojis.js';

const ARTIST_SUFFIX_PATTERNS: RegExp[] = [
  /\s*[-–—]\s*topic\s*$/i,
  /\s*(?:[-–—]\s*)?vevo\s*$/i,
  /\s*[-–—]\s*official(?:\s+(?:music\s+)?channel)?\s*$/i,
  /\s+official(?:\s+music)?\s+channel\s*$/i,
  /\s*\(\s*official(?:\s+(?:music\s+)?channel)?\s*\)\s*$/i,
];

const CLUTTER_TAG_INNER = [
  'official\\s+(?:music\\s+|lyric(?:s)?\\s+|audio\\s+|visualizer\\s+|visualiser\\s+|performance\\s+|hd\\s+|4k\\s+|live\\s+)?(?:video|audio|visualizer|visualiser|mv|m\\/v|stream|track)',
  'official\\s+music\\s+video',
  'official\\s+lyric(?:s)?\\s+video',
  'official\\s+audio',
  'official\\s+visualizer',
  'official\\s+visualiser',
  'official\\s+video',
  'official\\s+mv',
  'official\\s+m\\/v',
  'official',
  'music\\s+video',
  'lyric(?:s)?\\s+video',
  'color\\s+coded\\s+lyrics',
  'colour\\s+coded\\s+lyrics',
  'performance\\s+video',
  'dance\\s+practice',
  'video\\s+clip',
  'clip\\s+officiel',
  'with\\s+lyrics',
  'w\\/\\s*lyrics',
  'audio\\s+only',
  'full\\s+audio',
  'high\\s+quality',
  'lyrics',
  'audio',
  'visualizer',
  'visualiser',
  'hd',
  'hq',
  '4k',
  '8k',
  'uhd',
  'mv',
  'm\\/v',
].join('|');

const BRACKETED_CLUTTER_REGEX = new RegExp(
  `\\s*[(\\[【]\\s*(?:${CLUTTER_TAG_INNER})(?:\\s*[/|,-]\\s*(?:${CLUTTER_TAG_INNER}))*\\s*[)\\]】]`,
  'gi',
);

const TRAILING_SEPARATOR_CLUTTER_REGEX = new RegExp(
  `\\s*(?:\\||\\/\\/|[-–—])\\s*(?:${CLUTTER_TAG_INNER})\\s*$`,
  'i',
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Pure, idempotent display-only sanitizer for artist/channel names.
 * Strips YouTube channel noise such as `- Topic`, `VEVO`, `- Official`, and `Official Channel`.
 */
export function sanitizeArtistName(author: string | null | undefined): string {
  if (!author) return 'Unknown Artist';
  let cleaned = collapseWhitespace(stripEmojis(author));
  if (!cleaned) return 'Unknown Artist';

  let previous = '';
  while (cleaned !== previous) {
    previous = cleaned;
    for (const pattern of ARTIST_SUFFIX_PATTERNS) {
      cleaned = cleaned.replace(pattern, '').trim();
    }
  }

  cleaned = collapseWhitespace(cleaned);
  return cleaned || 'Unknown Artist';
}

/**
 * Pure, idempotent display-only sanitizer for track titles.
 * Strips common YouTube video/audio clutter tags and redundant leading `Artist - ` prefixes.
 */
export function sanitizeTrackTitle(
  title: string | null | undefined,
  author?: string | null,
): string {
  if (!title) return '';
  const original = collapseWhitespace(stripEmojis(title));
  if (!original) return '';

  let cleaned = original;
  let previous = '';
  while (cleaned !== previous) {
    previous = cleaned;
    cleaned = cleaned.replace(BRACKETED_CLUTTER_REGEX, ' ');
    cleaned = cleaned.replace(TRAILING_SEPARATOR_CLUTTER_REGEX, '');
    cleaned = collapseWhitespace(cleaned);
  }

  if (author) {
    const cleanAuthor = sanitizeArtistName(author);
    if (cleanAuthor && cleanAuthor !== 'Unknown Artist') {
      const prefixPattern = new RegExp(
        `^${escapeRegExp(cleanAuthor)}\\s*[-–—]\\s+(.+)$`,
        'i',
      );
      const match = cleaned.match(prefixPattern);
      if (match?.[1]) {
        const remainder = collapseWhitespace(match[1]);
        if (remainder) {
          cleaned = remainder;
        }
      }
    }
  }

  cleaned = collapseWhitespace(cleaned);
  return cleaned || original;
}

/**
 * Pure, idempotent display-only sanitizer for Daily Mix subtitles.
 * Formats from sanitized, deduplicated `seedArtists` when available; otherwise cleans `- Topic` / `VEVO` suffixes.
 */
export function sanitizeDailyMixSubtitle(
  subtitle: string | null | undefined,
  seedArtists?: string[],
): string {
  if (seedArtists && seedArtists.length > 0) {
    const seen = new Set<string>();
    const cleaned: string[] = [];
    for (const artist of seedArtists) {
      const name = sanitizeArtistName(artist);
      if (!name || name === 'Unknown Artist') continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cleaned.push(name);
    }

    if (cleaned.length > 0) {
      return `Featuring ${cleaned.slice(0, 3).join(', ')}${cleaned.length > 3 ? ' and more' : ''}`;
    }
  }

  if (!subtitle) return '';
  let cleaned = stripEmojis(subtitle)
    .replace(/\s*[-–—]\s*topic\b/gi, '')
    .replace(/(?:\s*[-–—]\s*)?\s*vevo\b/gi, '')
    .replace(/\s+,/g, ',');
  cleaned = collapseWhitespace(cleaned);
  return cleaned;
}
