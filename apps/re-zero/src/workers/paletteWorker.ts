import { buildThemeFromImagePalette, extractPaletteFromPixels } from '../lib/paletteExtractor';

interface PaletteWorkerRequest {
  id: number;
  dataUrl: string;
  preferDark?: boolean;
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<PaletteWorkerRequest>) => void) | null;
  postMessage: (message: unknown) => void;
};

scope.onmessage = async (event) => {
  const { id, dataUrl, preferDark } = event.data;
  try {
    const response = await fetch(dataUrl);
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);
    const size = 64;
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable');
    ctx.drawImage(bitmap, 0, 0, size, size);
    bitmap.close();
    const imageData = ctx.getImageData(0, 0, size, size);
    const raw = extractPaletteFromPixels(imageData.data, size, size);
    scope.postMessage({ id, palette: buildThemeFromImagePalette(raw, preferDark) });
  } catch (err) {
    scope.postMessage({
      id,
      error: err instanceof Error ? err.message : 'Palette extraction failed',
    });
  }
};
