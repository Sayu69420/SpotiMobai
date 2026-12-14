const CUSTOM_EMOTE_SYNTAX_REGEX = /<a?:[a-zA-Z0-9_]+:\d+>/g;
const KEYCAP_EMOJI_REGEX = /[#*0-9]\uFE0F?\u20E3/gu;
const REGIONAL_INDICATOR_REGEX = /[\u{1F1E6}-\u{1F1FF}]/gu;
const UNICODE_EMOJI_SEQUENCE_REGEX =
  /\p{Extended_Pictographic}(?:\uFE0F|\uFE0E|[\u{1F3FB}-\u{1F3FF}]|\u200D\p{Extended_Pictographic}|[\u{E0020}-\u{E007F}])*/gu;
const ORPHAN_EMOJI_MODIFIERS_REGEX = /[\uFE0E\uFE0F\u200D\u20E3]/gu;

/**
 * Pure, idempotent utility that removes all Unicode emojis (pictographics,
 * ZWJ sequences, variation selectors, skin-tone modifiers, flag regional
 * indicators, keycap sequences, tag sequences) and custom chat emote syntax
 * (`<a?:name:id>`), then collapses extra whitespace per line and trims cleanly.
 */
export function stripEmojis(text: string | null | undefined): string {
  if (!text) return '';

  const stripped = text
    .replace(CUSTOM_EMOTE_SYNTAX_REGEX, ' ')
    .replace(KEYCAP_EMOJI_REGEX, ' ')
    .replace(REGIONAL_INDICATOR_REGEX, ' ')
    .replace(UNICODE_EMOJI_SEQUENCE_REGEX, ' ')
    .replace(ORPHAN_EMOJI_MODIFIERS_REGEX, '');

  if (stripped.includes('\n')) {
    return stripped
      .split(/\r?\n/)
      .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
      .join('\n')
      .trim();
  }

  return stripped.replace(/[ \t]{2,}/g, ' ').trim();
}
