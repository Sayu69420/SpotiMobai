import {
  inferBackgroundMediaKind,
  type CustomBackgroundConfig,
  type CustomBackgroundMediaKind,
} from '@kaijin-re-zero/shared';

export function resolveCustomBackgroundMediaKind(
  bg: Pick<CustomBackgroundConfig, 'mediaKind' | 'imageFileName'>,
): CustomBackgroundMediaKind {
  if (bg.mediaKind === 'video' || bg.mediaKind === 'gif') {
    return bg.mediaKind;
  }
  return inferBackgroundMediaKind(bg.imageFileName);
}

export interface LiveBackgroundFreezeInput {
  windowVisible: boolean;
  windowFocused: boolean;
  isLowPowerMode: boolean;
  performanceMode: boolean;
  efficiencyActive: boolean;
  fullscreenGame: boolean;
  prefersReducedMotion: boolean;
  pauseWhenUnfocused: boolean;
}

/**
 * Pure freeze decision for live GIF/MP4 backdrops.
 * Always freezes when hidden, in performance/efficiency mode, during fullscreen gaming,
 * or under reduced-motion preference so background GPU stays at 0.00% and TrySuspend succeeds.
 */
export function shouldFreezeLiveBackground(input: LiveBackgroundFreezeInput): boolean {
  if (
    !input.windowVisible ||
    input.performanceMode ||
    input.efficiencyActive ||
    input.fullscreenGame ||
    input.prefersReducedMotion
  ) {
    return true;
  }
  if (input.pauseWhenUnfocused && (!input.windowFocused || input.isLowPowerMode)) {
    return true;
  }
  return false;
}
