import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { TexturePreset } from '@kaijin-re-zero/shared';
import {
  resolveCustomBackgroundMediaKind,
  shouldFreezeLiveBackground,
} from '@/lib/liveBackground';
import { getPrebakedTextureTile } from '@/lib/textureTiles';
import { isDarkTheme, useUiStore } from '@/store/useUiStore';

/**
 * Static pre-baked PNG tile texture overlays (zero live SVG `<feTurbulence>` filters,
 * zero network requests, zero per-frame JS loops).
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
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      return {
        backgroundImage: `url("${tile.dataUrl}")`,
        backgroundRepeat: 'repeat',
        backgroundSize: `${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.42,
        mixBlendMode: dark ? 'screen' : 'multiply',
      };
    }

    case 'paper': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      return {
        backgroundImage: `url("${tile.dataUrl}")`,
        backgroundRepeat: 'repeat',
        backgroundSize: `${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.45,
        mixBlendMode: dark ? 'soft-light' : 'multiply',
      };
    }

    case 'brushed-metal': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      const hi = dark ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.42)';
      const lo = dark ? 'rgba(0,0,0,0.18)' : 'rgba(15,23,42,0.06)';
      return {
        backgroundImage: `url("${tile.dataUrl}"), linear-gradient(125deg, ${hi}, transparent 45%, ${lo})`,
        backgroundRepeat: 'repeat, no-repeat',
        backgroundSize: `${tile.size}px ${tile.size}px, 100% 100%`,
        opacity: alpha * 0.55,
        mixBlendMode: dark ? 'overlay' : 'multiply',
      };
    }

    case 'frosted-glass': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      const sheen = dark
        ? 'linear-gradient(135deg, rgba(255,255,255,0.12), transparent 55%, rgba(255,255,255,0.06))'
        : 'linear-gradient(135deg, rgba(255,255,255,0.6), transparent 55%, rgba(255,255,255,0.3))';
      return {
        backgroundImage: `${sheen}, url("${tile.dataUrl}")`,
        backgroundRepeat: 'no-repeat, repeat',
        backgroundSize: `100% 100%, ${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.5,
        mixBlendMode: dark ? 'screen' : 'soft-light',
      };
    }

    case 'noise-gradient': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      const c1 = dark ? 'rgba(129, 140, 248, 0.28)' : 'rgba(99, 102, 241, 0.16)';
      const c2 = dark ? 'rgba(244, 114, 182, 0.22)' : 'rgba(236, 72, 153, 0.12)';
      return {
        backgroundImage: `radial-gradient(circle at 18% 22%, ${c1}, transparent 55%), radial-gradient(circle at 82% 78%, ${c2}, transparent 58%), url("${tile.dataUrl}")`,
        backgroundRepeat: 'no-repeat, no-repeat, repeat',
        backgroundSize: `100% 100%, 100% 100%, ${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.6,
        mixBlendMode: dark ? 'screen' : 'multiply',
      };
    }

    case 'fabric': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      return {
        backgroundImage: `url("${tile.dataUrl}")`,
        backgroundRepeat: 'repeat',
        backgroundSize: `${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.65,
        mixBlendMode: dark ? 'screen' : 'multiply',
      };
    }

    case 'topographic': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      return {
        backgroundImage: `url("${tile.dataUrl}")`,
        backgroundRepeat: 'repeat',
        backgroundSize: `${tile.size}px ${tile.size}px`,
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
  const customBackgroundBakedUrl = useUiStore((s) => s.customBackgroundBakedUrl);
  const customBackgroundPreviewing = useUiStore((s) => s.customBackgroundPreviewing);
  const performanceMode = useUiStore((s) => s.performanceMode);
  const isLowPowerMode = useUiStore((s) => s.isLowPowerMode);
  const windowVisible = useUiStore((s) => s.windowVisible);
  const windowFocused = useUiStore((s) => s.windowFocused);
  const efficiencyState = useUiStore((s) => s.efficiencyState);
  const pushToast = useUiStore((s) => s.pushToast);

  const [prefersReducedMotion, setPrefersReducedMotion] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const errorUrlRef = useRef<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e: MediaQueryListEvent) => setPrefersReducedMotion(e.matches);
    setPrefersReducedMotion(mq.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  const dark = isDarkTheme(theme);
  const mediaKind = resolveCustomBackgroundMediaKind(customBackground);
  const efficiencyActive = Boolean(efficiencyState?.active);
  const liveFrozen = shouldFreezeLiveBackground({
    windowVisible,
    windowFocused,
    isLowPowerMode,
    performanceMode,
    efficiencyActive,
    fullscreenGame: Boolean(efficiencyState?.fullscreenGame),
    prefersReducedMotion,
    pauseWhenUnfocused: customBackground.pauseWhenUnfocused ?? true,
  });

  // Sync video playbackRate and pause/play strictly on freeze transitions
  useEffect(() => {
    const video = videoRef.current;
    if (!video || mediaKind !== 'video' || !customBackground.enabled || !customBackgroundDataUrl) {
      return;
    }
    const rate = Number.isFinite(customBackground.playbackRate)
      ? Math.max(0.25, Math.min(2.0, customBackground.playbackRate))
      : 1.0;
    video.playbackRate = rate;
    if (liveFrozen) {
      video.pause();
    } else {
      void video.play().catch(() => undefined);
    }
  }, [mediaKind, customBackground.enabled, customBackground.playbackRate, customBackgroundDataUrl, liveFrozen]);

  // Explicitly detach video source on unmount or URL change so WebView2 releases DXVA/VRAM immediately
  useEffect(() => {
    const video = videoRef.current;
    errorUrlRef.current = null;
    return () => {
      if (video) {
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
    };
  }, [mediaKind, customBackground.enabled, customBackgroundDataUrl]);

  const textureStyle = useMemo(
    () => buildTextureStyle(texturePreset, textureIntensity, dark),
    [texturePreset, textureIntensity, dark],
  );

  const isLiveMedia = mediaKind === 'video' || mediaKind === 'gif';
  const useBaked = Boolean(
    !isLiveMedia && customBackground.enabled && customBackgroundBakedUrl && !customBackgroundPreviewing,
  );
  const hasRawPreview = Boolean(
    !isLiveMedia && customBackground.enabled && customBackgroundDataUrl,
  );
  const hasLiveBg = Boolean(
    isLiveMedia && customBackground.enabled && (customBackgroundDataUrl || customBackgroundBakedUrl),
  );

  if (!useBaked && !hasRawPreview && !hasLiveBg && !textureStyle) {
    return null;
  }

  const effectiveBlur = !performanceMode && customBackground.blurPx > 0 ? customBackground.blurPx : 0;
  const liveScale =
    customBackground.zoom / 100 + (effectiveBlur > 0 ? effectiveBlur * 0.008 : 0);
  const dimOpacity = Math.max(0, Math.min(0.85, customBackground.dimPercent / 100));
  const useStaticPosterForPower =
    Boolean(customBackgroundBakedUrl) && (performanceMode || efficiencyActive);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden select-none"
    >
      {/* Live MP4 Background with HTTP 206 streaming & zero-GPU freeze */}
      {hasLiveBg && mediaKind === 'video' && (
        <>
          {useStaticPosterForPower && customBackgroundBakedUrl ? (
            <div
              className="absolute inset-0 bg-cover bg-no-repeat"
              style={{
                backgroundImage: `url("${customBackgroundBakedUrl}")`,
                backgroundPosition: `${customBackground.positionX}% ${customBackground.positionY}%`,
                transform:
                  customBackground.zoom !== 100
                    ? `scale(${(customBackground.zoom / 100).toFixed(2)})`
                    : undefined,
              }}
            />
          ) : (
            <>
              {customBackgroundDataUrl && (
                <video
                  ref={videoRef}
                  src={customBackgroundDataUrl}
                  poster={customBackgroundBakedUrl ?? undefined}
                  muted
                  loop
                  playsInline
                  preload="auto"
                  disablePictureInPicture
                  disableRemotePlayback
                  aria-hidden="true"
                  onError={() => {
                    if (errorUrlRef.current === customBackgroundDataUrl) return;
                    errorUrlRef.current = customBackgroundDataUrl;
                    pushToast('error', 'Unsupported MP4 codec — please use H.264/AVC MP4');
                  }}
                  className="absolute inset-0 h-full w-full object-cover"
                  style={{
                    objectPosition: `${customBackground.positionX}% ${customBackground.positionY}%`,
                    transform: liveScale !== 1 ? `scale(${liveScale.toFixed(3)})` : undefined,
                    filter: effectiveBlur > 0 ? `blur(${effectiveBlur}px)` : undefined,
                  }}
                />
              )}
              <div
                className="absolute inset-0"
                style={{
                  backgroundColor: dark ? '#08080b' : '#f4f4f8',
                  opacity: dimOpacity,
                }}
              />
            </>
          )}
        </>
      )}

      {/* Live Animated GIF Background: unmounts animated <img> when frozen so Chromium stops decoding frames */}
      {hasLiveBg && mediaKind === 'gif' && (
        <>
          {liveFrozen && customBackgroundBakedUrl ? (
            <div
              className="absolute inset-0 bg-cover bg-no-repeat"
              style={{
                backgroundImage: `url("${customBackgroundBakedUrl}")`,
                backgroundPosition: `${customBackground.positionX}% ${customBackground.positionY}%`,
                transform:
                  customBackground.zoom !== 100
                    ? `scale(${(customBackground.zoom / 100).toFixed(2)})`
                    : undefined,
              }}
            />
          ) : (
            customBackgroundDataUrl && (
              <>
                <img
                  src={customBackgroundDataUrl}
                  alt=""
                  decoding="async"
                  draggable={false}
                  className="absolute inset-0 h-full w-full object-cover"
                  style={{
                    objectPosition: `${customBackground.positionX}% ${customBackground.positionY}%`,
                    transform: liveScale !== 1 ? `scale(${liveScale.toFixed(3)})` : undefined,
                    filter: effectiveBlur > 0 ? `blur(${effectiveBlur}px)` : undefined,
                  }}
                />
                <div
                  className="absolute inset-0"
                  style={{
                    backgroundColor: dark ? '#08080b' : '#f4f4f8',
                    opacity: dimOpacity,
                  }}
                />
              </>
            )
          )}
        </>
      )}

      {/* Pre-baked custom static background: ZERO live CSS blur filter and ZERO separate scrim layer at rest */}
      {useBaked && customBackgroundBakedUrl ? (
        <div
          className="absolute inset-0 bg-cover bg-no-repeat"
          style={{
            backgroundImage: `url("${customBackgroundBakedUrl}")`,
            backgroundPosition: `${customBackground.positionX}% ${customBackground.positionY}%`,
            transform:
              customBackground.zoom !== 100
                ? `scale(${(customBackground.zoom / 100).toFixed(2)})`
                : undefined,
          }}
        />
      ) : (
        hasRawPreview &&
        customBackgroundDataUrl && (
          <>
            <div
              className="absolute inset-0 bg-cover bg-no-repeat"
              style={{
                backgroundImage: `url("${customBackgroundDataUrl}")`,
                backgroundPosition: `${customBackground.positionX}% ${customBackground.positionY}%`,
                transform: `scale(${(customBackground.zoom / 100).toFixed(2)})`,
                filter:
                  !performanceMode && customBackground.blurPx > 0
                    ? `blur(${customBackground.blurPx}px)`
                    : undefined,
              }}
            />
            <div
              className="absolute inset-0"
              style={{
                backgroundColor: dark ? '#08080b' : '#f4f4f8',
                opacity: dimOpacity,
              }}
            />
          </>
        )
      )}

      {/* Pre-baked static PNG tile surface texture layer */}
      {textureStyle && <div className="absolute inset-0" style={textureStyle} />}
    </div>
  );
};
