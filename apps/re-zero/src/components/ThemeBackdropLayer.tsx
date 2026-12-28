import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { TexturePreset } from '@kaijin-re-zero/shared';
import { isDarkTheme, useUiStore } from '@/store/useUiStore';

/**
 * Lightweight procedural/tileable SVG & CSS texture generators.
 * Zero network requests, zero per-frame JS loops, GPU-composited only.
 */
function buildTextureStyle(
  preset: TexturePreset,
  intensityPercent: number,
  dark: boolean,
): React.CSSProperties | null {
  if (preset === 'none' || intensityPercent <= 0) return null;
  const alpha = Math.max(0.02, Math.min(1, intensityPercent / 100));

  switch (preset) {
    case 'film-grain': {
      const svg = encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="3" stitchTiles="stitch"/></filter><rect width="160" height="160" filter="url(#n)" opacity="0.55"/></svg>`,
      );
      return {
        backgroundImage: `url("data:image/svg+xml,${svg}")`,
        backgroundSize: '160px 160px',
        opacity: alpha * 0.42,
        mixBlendMode: dark ? 'screen' : 'multiply',
      };
    }

    case 'paper': {
      const stroke = dark ? 'rgba(255,255,255,0.16)' : 'rgba(60,48,36,0.16)';
      const svg = encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180"><filter id="p"><feTurbulence type="fractalNoise" baseFrequency="0.04 0.45" numOctaves="4" stitchTiles="stitch"/></filter><rect width="180" height="180" filter="url(#p)" opacity="0.45"/><path d="M0 30 Q90 26 180 32 M0 95 Q90 100 180 94 M0 155 Q90 150 180 156" fill="none" stroke="${stroke}" stroke-width="0.6"/></svg>`,
      );
      return {
        backgroundImage: `url("data:image/svg+xml,${svg}")`,
        backgroundSize: '180px 180px',
        opacity: alpha * 0.45,
        mixBlendMode: dark ? 'soft-light' : 'multiply',
      };
    }

    case 'brushed-metal': {
      const hi = dark ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.55)';
      const lo = dark ? 'rgba(0,0,0,0.22)' : 'rgba(15,23,42,0.08)';
      return {
        backgroundImage: `repeating-linear-gradient(96deg, ${hi} 0px, ${hi} 1px, transparent 1px, transparent 4px, ${lo} 4px, ${lo} 5px), linear-gradient(125deg, ${hi}, transparent 45%, ${lo})`,
        opacity: alpha * 0.55,
        mixBlendMode: dark ? 'overlay' : 'multiply',
      };
    }

    case 'frosted-glass': {
      const svg = encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><filter id="f"><feTurbulence type="turbulence" baseFrequency="0.65" numOctaves="2" stitchTiles="stitch"/></filter><rect width="120" height="120" filter="url(#f)" opacity="0.45"/></svg>`,
      );
      const sheen = dark
        ? 'linear-gradient(135deg, rgba(255,255,255,0.12), transparent 55%, rgba(255,255,255,0.06))'
        : 'linear-gradient(135deg, rgba(255,255,255,0.6), transparent 55%, rgba(255,255,255,0.3))';
      return {
        backgroundImage: `${sheen}, url("data:image/svg+xml,${svg}")`,
        backgroundSize: '100% 100%, 120px 120px',
        opacity: alpha * 0.5,
        mixBlendMode: dark ? 'screen' : 'soft-light',
      };
    }

    case 'noise-gradient': {
      const c1 = dark ? 'rgba(129, 140, 248, 0.28)' : 'rgba(99, 102, 241, 0.16)';
      const c2 = dark ? 'rgba(244, 114, 182, 0.22)' : 'rgba(236, 72, 153, 0.12)';
      const svg = encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="140" height="140"><filter id="g"><feTurbulence type="fractalNoise" baseFrequency="0.72" numOctaves="3" stitchTiles="stitch"/></filter><rect width="140" height="140" filter="url(#g)" opacity="0.48"/></svg>`,
      );
      return {
        backgroundImage: `radial-gradient(circle at 18% 22%, ${c1}, transparent 55%), radial-gradient(circle at 82% 78%, ${c2}, transparent 58%), url("data:image/svg+xml,${svg}")`,
        backgroundSize: '100% 100%, 100% 100%, 140px 140px',
        opacity: alpha * 0.6,
        mixBlendMode: dark ? 'screen' : 'multiply',
      };
    }

    case 'fabric': {
      const lineA = dark ? 'rgba(255,255,255,0.10)' : 'rgba(20,20,28,0.09)';
      const lineB = dark ? 'rgba(255,255,255,0.06)' : 'rgba(20,20,28,0.06)';
      return {
        backgroundImage: `repeating-linear-gradient(45deg, ${lineA} 0px, ${lineA} 1px, transparent 1px, transparent 6px), repeating-linear-gradient(-45deg, ${lineB} 0px, ${lineB} 1px, transparent 1px, transparent 6px)`,
        backgroundSize: '12px 12px',
        opacity: alpha * 0.65,
        mixBlendMode: dark ? 'screen' : 'multiply',
      };
    }

    case 'topographic': {
      const stroke = dark ? 'rgba(255,255,255,0.22)' : 'rgba(17,17,22,0.16)';
      const svg = encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240"><g fill="none" stroke="${stroke}" stroke-width="1"><path d="M-20 40 C 40 10, 90 80, 150 45 C 195 20, 225 50, 260 35"/><path d="M-20 85 C 50 55, 95 120, 160 90 C 205 68, 230 95, 260 80"/><path d="M-20 135 C 35 115, 110 175, 170 135 C 210 108, 235 140, 260 128"/><path d="M-20 185 C 55 155, 105 220, 175 182 C 215 160, 238 190, 260 178"/><path d="M-20 230 C 45 205, 100 250, 165 225 C 205 210, 230 232, 260 220"/><ellipse cx="120" cy="120" rx="54" ry="30" transform="rotate(-14 120 120)"/><ellipse cx="120" cy="120" rx="28" ry="15" transform="rotate(-14 120 120)"/></g></svg>`,
      );
      return {
        backgroundImage: `url("data:image/svg+xml,${svg}")`,
        backgroundSize: '240px 240px',
        opacity: alpha * 0.52,
      };
    }

    default:
      return null;
  }
}

export const ThemeBackdropLayer: React.FC = () => {
  const theme = useUiStore((s) => s.theme);
  const texturePreset = useUiStore((s) => s.texturePreset);
  const textureIntensity = useUiStore((s) => s.textureIntensity);
  const customBackground = useUiStore((s) => s.customBackground);
  const customBackgroundDataUrl = useUiStore((s) => s.customBackgroundDataUrl);
  const performanceMode = useUiStore((s) => s.performanceMode || s.efficiencyActive);
  const isLowPowerMode = useUiStore((s) => s.isLowPowerMode);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [docHidden, setDocHidden] = useState(
    () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  );
  const [frozenFrameUrl, setFrozenFrameUrl] = useState<string | null>(null);

  const dark = isDarkTheme(theme);

  const textureStyle = useMemo(
    () => buildTextureStyle(texturePreset, textureIntensity, dark),
    [texturePreset, textureIntensity, dark],
  );

  const hasCustomMedia = Boolean(customBackground.enabled && customBackgroundDataUrl);
  const isVideo =
    customBackground.mediaType === 'video' ||
    Boolean(customBackground.mimeType?.startsWith('video/')) ||
    Boolean(customBackground.imageFileName && /\.(mp4|m4v|webm)$/i.test(customBackground.imageFileName));
  const isAnimatedImage =
    !isVideo &&
    (customBackground.mimeType === 'image/gif' ||
      customBackground.mimeType === 'image/webp' ||
      Boolean(customBackground.imageFileName && /\.(gif|webp)$/i.test(customBackground.imageFileName)));

  const liveEnabled = customBackground.liveEnabled ?? true;
  const pauseWhenBackgrounded = customBackground.pauseWhenBackgrounded ?? true;
  const playbackSpeed = Math.max(0.25, Math.min(2.0, customBackground.playbackSpeed ?? 1.0));
  const shouldPlayLive =
    hasCustomMedia &&
    liveEnabled &&
    !performanceMode &&
    !isLowPowerMode &&
    !(pauseWhenBackgrounded && docHidden);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => setDocHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // Keep <video> playback state and speed synced cleanly
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isVideo || !hasCustomMedia) return;
    try {
      video.playbackRate = playbackSpeed;
    } catch {
      // ignore unsupported rate error before metadata loads
    }
    if (shouldPlayLive) {
      void video.play().catch(() => undefined);
    } else {
      video.pause();
    }
  }, [isVideo, hasCustomMedia, shouldPlayLive, playbackSpeed, customBackgroundDataUrl]);

  // Capture a static first-frame snapshot when pausing animated GIF/WebP
  useEffect(() => {
    if (!hasCustomMedia || !isAnimatedImage || shouldPlayLive || !customBackgroundDataUrl) {
      setFrozenFrameUrl(null);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (cancelled) return;
      try {
        const w = Math.min(1280, img.naturalWidth || 640);
        const h = Math.min(1280, img.naturalHeight || 640);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, w, h);
          setFrozenFrameUrl(canvas.toDataURL('image/jpeg', 0.88));
        }
      } catch {
        setFrozenFrameUrl(null);
      }
    };
    img.src = customBackgroundDataUrl;
    return () => {
      cancelled = true;
    };
  }, [hasCustomMedia, isAnimatedImage, shouldPlayLive, customBackgroundDataUrl]);

  if (!hasCustomMedia && !textureStyle) {
    return null;
  }

  const mediaStyle: React.CSSProperties = {
    objectPosition: `${customBackground.positionX}% ${customBackground.positionY}%`,
    transform: `scale(${(customBackground.zoom / 100).toFixed(2)}) translateZ(0)`,
    filter:
      !performanceMode && customBackground.blurPx > 0
        ? `blur(${customBackground.blurPx}px)`
        : undefined,
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden select-none"
    >
      {/* Live Video or Custom Image/GIF/WebP Background */}
      {hasCustomMedia && customBackgroundDataUrl && (
        <>
          {isVideo ? (
            <video
              ref={videoRef}
              key={customBackgroundDataUrl}
              src={customBackgroundDataUrl}
              autoPlay={shouldPlayLive}
              loop
              muted
              playsInline
              disablePictureInPicture
              disableRemotePlayback
              crossOrigin="anonymous"
              preload="auto"
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                try {
                  v.playbackRate = playbackSpeed;
                } catch {
                  // ignore
                }
                if (shouldPlayLive) {
                  void v.play().catch(() => undefined);
                } else {
                  v.pause();
                }
              }}
              className="absolute inset-0 h-full w-full object-cover transition-[filter,transform] duration-300 ease-out"
              style={mediaStyle}
            />
          ) : (
            <img
              src={!shouldPlayLive && frozenFrameUrl ? frozenFrameUrl : customBackgroundDataUrl}
              alt=""
              crossOrigin="anonymous"
              decoding="async"
              className="absolute inset-0 h-full w-full object-cover transition-[filter,transform] duration-300 ease-out"
              style={mediaStyle}
            />
          )}

          {/* Contrast-preserving dim scrim */}
          <div
            className="absolute inset-0 transition-opacity duration-200"
            style={{
              backgroundColor: dark ? '#08080b' : '#f4f4f8',
              opacity: Math.max(0, Math.min(0.85, customBackground.dimPercent / 100)),
            }}
          />
        </>
      )}

      {/* Procedural/tileable surface texture layer */}
      {textureStyle && <div className="absolute inset-0" style={textureStyle} />}
    </div>
  );
};
