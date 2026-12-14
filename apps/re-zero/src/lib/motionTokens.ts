export type LiquidIntensity = 'subtle' | 'standard' | 'expressive';

export const LIQUID_EASE = [0.22, 1, 0.36, 1] as const;

export interface LiquidSpringSpec {
  type: 'spring';
  stiffness: number;
  damping: number;
  mass: number;
}

export const LIQUID_SPRING_CONFIGS: Readonly<Record<LiquidIntensity, LiquidSpringSpec>> = {
  subtle: { type: 'spring', stiffness: 460, damping: 36, mass: 0.85 },
  standard: { type: 'spring', stiffness: 360, damping: 28, mass: 0.9 },
  expressive: { type: 'spring', stiffness: 290, damping: 22, mass: 0.95 },
};

export interface LiquidMorphOptions {
  intensity?: LiquidIntensity;
  duration?: number;
  reducedMotion?: boolean;
}

export interface LiquidMorphPreset {
  reduced: boolean;
  spring: LiquidSpringSpec | { duration: number; ease: readonly [number, number, number, number] };
  transition: {
    duration: number;
    ease: readonly [number, number, number, number];
  };
  initial: {
    opacity: number;
    scale?: number;
    y?: number;
    filter?: string;
  };
  animate: {
    opacity: number;
    scale?: number;
    y?: number;
    filter?: string;
  };
  exit: {
    opacity: number;
    scale?: number;
    y?: number;
    filter?: string;
  };
}

/**
 * Generates GPU-composited Liquid Morph motion tokens (`transform`, `opacity`, `filter`).
 * Automatically degrades to a crisp opacity-only fade when `reducedMotion` is true.
 */
export function getLiquidMorphConfig(options: LiquidMorphOptions = {}): LiquidMorphPreset {
  const intensity = options.intensity ?? 'standard';
  const reduced = Boolean(options.reducedMotion);

  if (reduced) {
    const dur = options.duration ?? 0.12;
    return {
      reduced: true,
      spring: { duration: dur, ease: LIQUID_EASE },
      transition: { duration: dur, ease: LIQUID_EASE },
      initial: { opacity: 0 },
      animate: { opacity: 1 },
      exit: { opacity: 0 },
    };
  }

  const scaleOffset = intensity === 'subtle' ? 0.985 : intensity === 'expressive' ? 0.955 : 0.972;
  const blurPx = intensity === 'subtle' ? 2 : intensity === 'expressive' ? 6 : 4;
  const yOffset = intensity === 'subtle' ? 4 : intensity === 'expressive' ? 10 : 6;
  const duration = options.duration ?? (intensity === 'subtle' ? 0.18 : intensity === 'expressive' ? 0.3 : 0.24);

  return {
    reduced: false,
    spring: LIQUID_SPRING_CONFIGS[intensity],
    transition: { duration, ease: LIQUID_EASE },
    initial: {
      opacity: 0,
      scale: scaleOffset,
      y: yOffset,
      filter: `blur(${blurPx}px)`,
    },
    animate: {
      opacity: 1,
      scale: 1,
      y: 0,
      filter: 'blur(0px)',
    },
    exit: {
      opacity: 0,
      scale: scaleOffset,
      y: -Math.round(yOffset * 0.5),
      filter: `blur(${blurPx}px)`,
    },
  };
}
