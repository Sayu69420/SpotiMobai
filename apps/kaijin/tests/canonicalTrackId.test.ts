import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getEquivalentTrackIds,
  isLegacyBareYoutubeId,
  isSameTrackId,
  parseCanonicalTrackId,
  stripCanonicalPrefix,
  toCanonicalTrackId,
} from '@kaijin-re-zero/shared';

describe('Canonical Track IDs & Legacy SQLite Compatibility', () => {
  it('formats canonical IDs for yt, sc, sp, and local sources idempotently', () => {
    assert.equal(toCanonicalTrackId('youtube', 'dQw4w9WgXcQ'), 'yt:dQw4w9WgXcQ');
    assert.equal(toCanonicalTrackId('ytmusic', 'dQw4w9WgXcQ'), 'yt:dQw4w9WgXcQ');
    assert.equal(toCanonicalTrackId('yt', 'yt:dQw4w9WgXcQ'), 'yt:dQw4w9WgXcQ');
    assert.equal(toCanonicalTrackId('soundcloud', '123456789'), 'sc:123456789');
    assert.equal(toCanonicalTrackId('spotify', '4cOdK2wGLETKBW3PvgPWqT'), 'sp:4cOdK2wGLETKBW3PvgPWqT');
    assert.equal(toCanonicalTrackId('local', 'abc123def456'), 'local:abc123def456');
  });

  it('parses canonical prefixes and legacy bare 11-char YouTube IDs accurately', () => {
    assert.deepEqual(parseCanonicalTrackId('yt:dQw4w9WgXcQ'), {
      prefix: 'yt',
      source: 'youtube',
      rawId: 'dQw4w9WgXcQ',
      canonicalId: 'yt:dQw4w9WgXcQ',
      isLegacyYoutubeId: false,
    });

    assert.deepEqual(parseCanonicalTrackId('dQw4w9WgXcQ'), {
      prefix: 'yt',
      source: 'youtube',
      rawId: 'dQw4w9WgXcQ',
      canonicalId: 'yt:dQw4w9WgXcQ',
      isLegacyYoutubeId: true,
    });

    assert.deepEqual(parseCanonicalTrackId('sc:417474360'), {
      prefix: 'sc',
      source: 'soundcloud',
      rawId: '417474360',
      canonicalId: 'sc:417474360',
      isLegacyYoutubeId: false,
    });

    assert.deepEqual(parseCanonicalTrackId('sp:0DiWol3AO6WpXZgp0goxAV'), {
      prefix: 'sp',
      source: 'spotify',
      rawId: '0DiWol3AO6WpXZgp0goxAV',
      canonicalId: 'sp:0DiWol3AO6WpXZgp0goxAV',
      isLegacyYoutubeId: false,
    });

    assert.deepEqual(parseCanonicalTrackId('local:my-file-id'), {
      prefix: 'local',
      source: 'local',
      rawId: 'my-file-id',
      canonicalId: 'local:my-file-id',
      isLegacyYoutubeId: false,
    });

    assert.equal(isLegacyBareYoutubeId('dQw4w9WgXcQ'), true);
    assert.equal(isLegacyBareYoutubeId('yt:dQw4w9WgXcQ'), false);
    assert.equal(isLegacyBareYoutubeId('too-short'), false);
  });

  it('strips prefixes and compares track IDs across legacy and canonical forms', () => {
    assert.equal(stripCanonicalPrefix('yt:dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(stripCanonicalPrefix('sc:998877'), '998877');
    assert.equal(stripCanonicalPrefix('sp:4cOdK2wGLETKBW3PvgPWqT'), '4cOdK2wGLETKBW3PvgPWqT');
    assert.equal(stripCanonicalPrefix('local:song-1'), 'song-1');
    assert.equal(stripCanonicalPrefix('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');

    assert.equal(isSameTrackId('dQw4w9WgXcQ', 'yt:dQw4w9WgXcQ'), true);
    assert.equal(isSameTrackId('yt:dQw4w9WgXcQ', 'yt:dQw4w9WgXcQ'), true);
    assert.equal(isSameTrackId('sc:12345678901', 'yt:12345678901'), false);
    assert.equal(isSameTrackId('local:C:\\Music\\song.flac', 'c:\\music\\song.flac'), true);
    assert.equal(isSameTrackId('', 'yt:dQw4w9WgXcQ'), false);

    const variants = getEquivalentTrackIds('yt:dQw4w9WgXcQ');
    assert.ok(variants.includes('yt:dQw4w9WgXcQ'));
    assert.ok(variants.includes('dQw4w9WgXcQ'));
  });
});
