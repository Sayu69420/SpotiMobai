import type { ExtractedPalette } from '@kaijin-re-zero/shared';

export type RgbTuple = [number, number, number];

export type ValidImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export type ValidLiveMediaMime = ValidImageMime | 'video/mp4' | 'video/webm';

export interface LiveMediaMagicResult {
  mime: ValidLiveMediaMime;
  ext: 'png' | 'jpg' | 'webp' | 'gif' | 'mp4' | 'webm';
  mediaType: 'image' | 'video';
  animated: boolean;
}

/**
 * Validates image or live video content via magic bytes (PNG, JPEG, WebP, GIF, MP4, WebM).
 */
export function validateLiveMediaMagicBytes(bytes: Uint8Array): LiveMediaMagicResult | null {
  const imgMime = validateImageMagicBytes(bytes);
  if (imgMime) {
    if (imgMime === 'image/png') {
      return { mime: imgMime, ext: 'png', mediaType: 'image', animated: false };
    }
    if (imgMime === 'image/jpeg') {
      return { mime: imgMime, ext: 'jpg', mediaType: 'image', animated: false };
    }
    if (imgMime === 'image/gif') {
      return { mime: imgMime, ext: 'gif', mediaType: 'image', animated: true };
    }
    // WebP: check for ANIM chunk
    let animated = false;
    for (let i = 12; i + 4 <= bytes.length; i += 1) {
      if (
        bytes[i] === 0x41 &&
        bytes[i + 1] === 0x4e &&
        bytes[i + 2] === 0x49 &&
        bytes[i + 3] === 0x4d
      ) {
        animated = true;
        break;
      }
    }
    return { mime: imgMime, ext: 'webp', mediaType: 'image', animated };
  }

  // MP4 / M4V / QuickTime ISO BMFF: offset 4..8 == "ftyp"
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return { mime: 'video/mp4', ext: 'mp4', mediaType: 'video', animated: true };
  }

  // WebM / Matroska EBML: 1A 45 DF A3
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return { mime: 'video/webm', ext: 'webm', mediaType: 'video', animated: true };
  }

  return null;
}

/**
 * Validates actual file content via magic bytes (never trusting file extensions).
 */
export function validateImageMagicBytes(bytes: Uint8Array): ValidImageMime | null {
  if (bytes.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: 47 49 46 38 ("GIF8")
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(Number.isFinite(n) ? n : 0)));
}

export function rgbToHex([r, g, b]: RgbTuple): string {
  return (
    '#' +
    [r, g, b]
      .map((c) => clampByte(c).toString(16).padStart(2, '0'))
      .join('')
  );
}

export function hexToRgb(hex: string): RgbTuple | null {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function rgbToHsl([r, g, b]: RgbTuple): [number, number, number] {
  const rn = clampByte(r) / 255;
  const gn = clampByte(g) / 255;
  const bn = clampByte(b) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;

  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [(h / 6) * 360, s, l];
}

export function hslToRgb([h, s, l]: [number, number, number]): RgbTuple {
  const hn = ((h % 360) + 360) % 360 / 360;
  const sn = Math.max(0, Math.min(1, s));
  const ln = Math.max(0, Math.min(1, l));
  if (sn === 0) {
    const v = clampByte(ln * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  return [
    clampByte(hue2rgb(p, q, hn + 1 / 3) * 255),
    clampByte(hue2rgb(p, q, hn) * 255),
    clampByte(hue2rgb(p, q, hn - 1 / 3) * 255),
  ];
}

/**
 * WCAG 2.1 relative luminance in [0, 1].
 */
export function relativeLuminance([r, g, b]: RgbTuple): number {
  const toLin = (c: number) => {
    const s = clampByte(c) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
}

/**
 * WCAG 2.1 contrast ratio in [1, 21].
 */
export function computeContrastRatio(a: RgbTuple, b: RgbTuple): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

/**
 * Automatically shifts `fg` lightness away from `bg` in HSL space until
 * WCAG AA (`>= minRatio`, default 4.5:1) is satisfied.
 */
export function enforceWcagContrast(
  fg: RgbTuple,
  bg: RgbTuple,
  minRatio = 4.5,
): { rgb: RgbTuple; ratio: number } {
  const initialRatio = computeContrastRatio(fg, bg);
  if (initialRatio >= minRatio) {
    return { rgb: fg, ratio: initialRatio };
  }

  const whiteRatio = computeContrastRatio([255, 255, 255], bg);
  const blackRatio = computeContrastRatio([0, 0, 0], bg);
  const goLighter = whiteRatio >= blackRatio;
  const [h, s, startL] = rgbToHsl(fg);

  let bestRgb = fg;
  let bestRatio = initialRatio;

  for (let step = 1; step <= 24; step++) {
    const t = step / 24;
    const nextL = goLighter ? startL + (1.0 - startL) * t : startL * (1 - t);
    const candidate = hslToRgb([h, s * (1 - t * 0.5), nextL]);
    const ratio = computeContrastRatio(candidate, bg);
    if (ratio > bestRatio) {
      bestRgb = candidate;
      bestRatio = ratio;
    }
    if (ratio >= minRatio) {
      return { rgb: candidate, ratio };
    }
  }

  // Final deterministic high-contrast fallback (every sRGB color has >= 4.58:1 against #fff or #000)
  const fallback: RgbTuple = goLighter ? [255, 255, 255] : [0, 0, 0];
  const fallbackRatio = computeContrastRatio(fallback, bg);
  return fallbackRatio >= bestRatio
    ? { rgb: fallback, ratio: fallbackRatio }
    : { rgb: bestRgb, ratio: bestRatio };
}

export interface RawExtractedPalette {
  dominant: RgbTuple;
  vibrant: RgbTuple;
  averageLuminance: number;
}

/**
 * Deterministic k-means (k = 5) color quantization on an RGBA pixel buffer.
 */
export function extractPaletteFromPixels(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): RawExtractedPalette {
  const totalPixels = Math.max(0, Math.min(Math.floor(rgba.length / 4), width * height));
  if (totalPixels === 0) {
    return {
      dominant: [24, 24, 28],
      vibrant: [56, 189, 248],
      averageLuminance: 0.1,
    };
  }

  // Sample up to ~1024 evenly spaced opaque pixels
  const stride = Math.max(1, Math.floor(totalPixels / 1024));
  const samples: RgbTuple[] = [];
  let lumSum = 0;

  for (let i = 0; i < totalPixels; i += stride) {
    const off = i * 4;
    const a = rgba[off + 3];
    if (a < 128) continue;
    const px: RgbTuple = [rgba[off], rgba[off + 1], rgba[off + 2]];
    samples.push(px);
    lumSum += relativeLuminance(px);
  }

  if (samples.length === 0) {
    return {
      dominant: [24, 24, 28],
      vibrant: [56, 189, 248],
      averageLuminance: 0.1,
    };
  }

  const k = Math.min(5, samples.length);
  const centroids: RgbTuple[] = [];
  for (let c = 0; c < k; c++) {
    const idx = Math.floor((c * samples.length) / k);
    centroids.push([...samples[idx]] as RgbTuple);
  }

  const counts = new Int32Array(k);
  for (let iter = 0; iter < 8; iter++) {
    const sumR = new Float64Array(k);
    const sumG = new Float64Array(k);
    const sumB = new Float64Array(k);
    counts.fill(0);

    for (const [r, g, b] of samples) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let c = 0; c < k; c++) {
        const dr = r - centroids[c][0];
        const dg = g - centroids[c][1];
        const db = b - centroids[c][2];
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = c;
        }
      }
      sumR[bestIdx] += r;
      sumG[bestIdx] += g;
      sumB[bestIdx] += b;
      counts[bestIdx] += 1;
    }

    for (let c = 0; c < k; c++) {
      if (counts[c] > 0) {
        centroids[c] = [
          Math.round(sumR[c] / counts[c]),
          Math.round(sumG[c] / counts[c]),
          Math.round(sumB[c] / counts[c]),
        ];
      }
    }
  }

  // Pick dominant cluster (highest population) and most vibrant balanced cluster
  let dominantIdx = 0;
  let vibrantIdx = 0;
  let bestVibrantScore = -1;

  for (let c = 0; c < k; c++) {
    if (counts[c] > counts[dominantIdx]) {
      dominantIdx = c;
    }
    const [, sat, light] = rgbToHsl(centroids[c]);
    const lightnessBalance = 1 - Math.abs(light - 0.52) * 1.4;
    const popWeight = Math.sqrt(counts[c] / samples.length);
    const score = sat * Math.max(0.15, lightnessBalance) * (0.4 + 0.6 * popWeight);
    if (score > bestVibrantScore) {
      bestVibrantScore = score;
      vibrantIdx = c;
    }
  }

  return {
    dominant: centroids[dominantIdx],
    vibrant: centroids[vibrantIdx],
    averageLuminance: lumSum / samples.length,
  };
}

/**
 * Generates a cohesive UI theme palette from extracted image colors with
 * mathematically guaranteed WCAG AA (>= 4.5:1) contrast on primary text and accents.
 */
export function buildThemeFromImagePalette(
  extracted: RawExtractedPalette,
  preferDark?: boolean,
): ExtractedPalette {
  const isDark = preferDark !== undefined ? preferDark : extracted.averageLuminance < 0.45;
  const [domH, domS] = rgbToHsl(extracted.dominant);
  const [vibH, vibS] = rgbToHsl(extracted.vibrant);

  // Subtle tinted surface that preserves readability
  const surfaceRgb = hslToRgb([
    domH,
    Math.min(0.24, domS * 0.45),
    isDark ? 0.11 : 0.96,
  ]);

  const rawText: RgbTuple = isDark ? [245, 245, 247] : [17, 17, 20];
  const primaryText = enforceWcagContrast(rawText, surfaceRgb, 7.0);

  const rawMuted: RgbTuple = hslToRgb([domH, Math.min(0.12, domS * 0.3), isDark ? 0.68 : 0.38]);
  const mutedText = enforceWcagContrast(rawMuted, surfaceRgb, 4.5);

  const rawAccent = hslToRgb([
    vibH,
    Math.max(0.45, Math.min(0.85, vibS)),
    isDark ? 0.64 : 0.42,
  ]);
  const safeAccent = enforceWcagContrast(rawAccent, surfaceRgb, 4.5);

  const accentStrongRgb = hslToRgb([
    vibH,
    Math.max(0.55, Math.min(0.92, vibS + 0.08)),
    isDark ? 0.54 : 0.34,
  ]);

  return {
    accent: rgbToHex(safeAccent.rgb),
    accentStrong: rgbToHex(accentStrongRgb),
    surfaceTint: rgbToHex(surfaceRgb),
    textPrimary: rgbToHex(primaryText.rgb),
    textMuted: rgbToHex(mutedText.rgb),
    contrastRatio: primaryText.ratio,
    isDark,
  };
}

interface PaletteWorkerResponse {
  id: number;
  palette?: ExtractedPalette;
  error?: string;
}

let paletteWorker: Worker | null = null;
let paletteWorkerId = 0;
const palettePending = new Map<
  number,
  { resolve: (palette: ExtractedPalette) => void; reject: (error: Error) => void }
>();

function getPaletteWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (paletteWorker) return paletteWorker;
  try {
    paletteWorker = new Worker(new URL('../workers/paletteWorker.ts', import.meta.url), {
      type: 'module',
    });
    paletteWorker.onmessage = (event: MessageEvent<PaletteWorkerResponse>) => {
      const pending = palettePending.get(event.data.id);
      if (!pending) return;
      palettePending.delete(event.data.id);
      if (event.data.palette) pending.resolve(event.data.palette);
      else pending.reject(new Error(event.data.error || 'Palette extraction failed'));
    };
    paletteWorker.onerror = () => {
      for (const pending of palettePending.values()) {
        pending.reject(new Error('Palette worker error'));
      }
      palettePending.clear();
      paletteWorker?.terminate();
      paletteWorker = null;
    };
    return paletteWorker;
  } catch {
    paletteWorker = null;
    return null;
  }
}

function extractPaletteInWorker(
  worker: Worker,
  dataUrl: string,
  preferDark?: boolean,
): Promise<ExtractedPalette> {
  const id = paletteWorkerId++;
  return new Promise((resolve, reject) => {
    palettePending.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, dataUrl, preferDark });
    } catch (err) {
      palettePending.delete(id);
      reject(err instanceof Error ? err : new Error('Palette worker post failed'));
    }
  });
}

/**
 * Browser helper: downscales a data URL onto a 64×64 canvas and runs k-means palette sync.
 * Uses a Web Worker when available so decoding and k-means never block the UI thread;
 * falls back to the main-thread canvas path when workers or OffscreenCanvas are missing.
 */
export async function extractPaletteFromDataUrl(
  dataUrl: string,
  preferDark?: boolean,
): Promise<ExtractedPalette> {
  const worker = getPaletteWorker();
  if (worker && typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function') {
    try {
      return await extractPaletteInWorker(worker, dataUrl, preferDark);
    } catch {
      // Fall through to the main-thread path.
    }
  }
  return extractPaletteFromDataUrlOnMainThread(dataUrl, preferDark);
}

function extractPaletteFromDataUrlOnMainThread(
  dataUrl: string,
  preferDark?: boolean,
): Promise<ExtractedPalette> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const size = 64;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          reject(new Error('Canvas 2D context unavailable'));
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const imageData = ctx.getImageData(0, 0, size, size);
        const raw = extractPaletteFromPixels(imageData.data, size, size);
        resolve(buildThemeFromImagePalette(raw, preferDark));
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Failed to decode background image'));
    img.src = dataUrl;
  });
}

/**
 * Extracts a WCAG AA palette from either a video URL (sampling a representative frame at
 * min(1s, 15% duration)) or an image/GIF/WebP URL (data: or CORS-enabled loopback HTTP).
 */
export async function extractPaletteFromMediaUrl(
  mediaUrl: string,
  mediaType: 'image' | 'video',
  preferDark?: boolean,
): Promise<ExtractedPalette> {
  if (mediaType !== 'video') {
    if (mediaUrl.startsWith('data:')) {
      return extractPaletteFromDataUrl(mediaUrl, preferDark);
    }
    return extractPaletteFromDataUrlOnMainThread(mediaUrl, preferDark);
  }

  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';

    let settled = false;
    const cleanup = () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
    const finishOk = (palette: ExtractedPalette) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      cleanup();
      resolve(palette);
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      cleanup();
      reject(err);
    };

    const sampleCurrentFrame = () => {
      try {
        const size = 64;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          finishErr(new Error('Canvas 2D context unavailable'));
          return;
        }
        ctx.drawImage(video, 0, 0, size, size);
        const imageData = ctx.getImageData(0, 0, size, size);
        const raw = extractPaletteFromPixels(imageData.data, size, size);
        finishOk(buildThemeFromImagePalette(raw, preferDark));
      } catch (err) {
        finishErr(err instanceof Error ? err : new Error('Failed to sample video frame'));
      }
    };

    const timer = window.setTimeout(() => {
      if (video.readyState >= 2) {
        sampleCurrentFrame();
      } else {
        finishOk(
          buildThemeFromImagePalette(
            {
              dominant: [24, 24, 30],
              vibrant: [99, 102, 241],
              averageLuminance: 0.14,
            },
            preferDark,
          ),
        );
      }
    }, 6000);

    video.onloadeddata = () => {
      const targetTime =
        Number.isFinite(video.duration) && video.duration > 0.3
          ? Math.min(1.0, video.duration * 0.15)
          : 0;
      if (targetTime > 0.05) {
        video.onseeked = () => sampleCurrentFrame();
        try {
          video.currentTime = targetTime;
        } catch {
          sampleCurrentFrame();
        }
      } else {
        sampleCurrentFrame();
      }
    };

    video.onerror = () => {
      finishOk(
        buildThemeFromImagePalette(
          {
            dominant: [24, 24, 30],
            vibrant: [99, 102, 241],
            averageLuminance: 0.14,
          },
          preferDark,
        ),
      );
    };

    video.src = mediaUrl;
    video.load();
  });
}
