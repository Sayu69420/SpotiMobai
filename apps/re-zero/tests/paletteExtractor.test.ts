import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildThemeFromImagePalette,
  computeContrastRatio,
  enforceWcagContrast,
  extractPaletteFromPixels,
  hexToRgb,
  validateImageMagicBytes,
  validateLiveMediaMagicBytes,
} from '../src/lib/paletteExtractor.js';

describe('paletteExtractor (Magic Bytes, K-Means & WCAG AA Contrast)', () => {
  it('validates real PNG, JPEG, WebP, and GIF magic bytes and rejects spoofed files', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
    ]);
    const htmlSpoof = new TextEncoder().encode('<html><script>alert(1)</script></html>');

    assert.equal(validateImageMagicBytes(png), 'image/png');
    assert.equal(validateImageMagicBytes(jpg), 'image/jpeg');
    assert.equal(validateImageMagicBytes(gif), 'image/gif');
    assert.equal(validateImageMagicBytes(webp), 'image/webp');
    assert.equal(validateImageMagicBytes(htmlSpoof), null);
    assert.equal(validateImageMagicBytes(new Uint8Array([1, 2, 3])), null);
  });

  it('validates live video (MP4, WebM) and animated WebP/GIF magic bytes', () => {
    const mp4 = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
    ]);
    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
    const animWebp = new TextEncoder().encode('RIFF____WEBPVP8X____ANIM');

    assert.deepEqual(validateLiveMediaMagicBytes(mp4), {
      mime: 'video/mp4',
      ext: 'mp4',
      mediaType: 'video',
      animated: true,
    });
    assert.deepEqual(validateLiveMediaMagicBytes(webm), {
      mime: 'video/webm',
      ext: 'webm',
      mediaType: 'video',
      animated: true,
    });
    assert.deepEqual(validateLiveMediaMagicBytes(animWebp), {
      mime: 'image/webp',
      ext: 'webp',
      mediaType: 'image',
      animated: true,
    });
    assert.equal(validateLiveMediaMagicBytes(new TextEncoder().encode('hello world')), null);
  });

  it('extracts dominant and vibrant clusters via k-means and guarantees >= 4.5:1 WCAG AA contrast', () => {
    // 16x16 synthetic sunset image: mostly deep indigo + vibrant coral highlight
    const w = 16;
    const h = 16;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const isHighlight = i % 5 === 0;
      rgba[i * 4] = isHighlight ? 245 : 22;
      rgba[i * 4 + 1] = isHighlight ? 98 : 26;
      rgba[i * 4 + 2] = isHighlight ? 72 : 52;
      rgba[i * 4 + 3] = 255;
    }

    const raw = extractPaletteFromPixels(rgba, w, h);
    assert.ok(raw.averageLuminance < 0.35);

    for (const preferDark of [true, false]) {
      const theme = buildThemeFromImagePalette(raw, preferDark);
      const surf = hexToRgb(theme.surfaceTint)!;
      const text = hexToRgb(theme.textPrimary)!;
      const muted = hexToRgb(theme.textMuted)!;
      const accent = hexToRgb(theme.accent)!;

      assert.ok(computeContrastRatio(text, surf) >= 7.0, 'Primary text must exceed 7:1 contrast');
      assert.ok(computeContrastRatio(muted, surf) >= 4.5, 'Muted text must meet WCAG AA 4.5:1');
      assert.ok(computeContrastRatio(accent, surf) >= 4.5, 'Accent must meet WCAG AA 4.5:1');
    }
  });

  it('enforces WCAG AA contrast even on tricky mid-gray backgrounds', () => {
    const midGray: [number, number, number] = [120, 120, 125];
    const lowContrastFg: [number, number, number] = [135, 130, 140];
    const fixed = enforceWcagContrast(lowContrastFg, midGray, 4.5);
    assert.ok(fixed.ratio >= 4.5, `Expected >= 4.5, got ${fixed.ratio}`);
  });
});
