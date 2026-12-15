import React from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { usePlayerStore } from '@/store/usePlayerStore';
import { isDarkTheme, useUiStore } from '@/store/useUiStore';

/**
 * Renders 3 slow-breathing radial gradient orbs behind the translucent app shell.
 * Crossfades smoothly whenever the active track's extracted 3-color palette changes.
 * Automatically hidden in Performance Mode or when Dynamic Album-Art Tint is disabled.
 */
export const AmbientMesh: React.FC = () => {
  const theme = useUiStore((s) => s.theme);
  const dynamicTintEnabled = useUiStore((s) => s.dynamicTintEnabled);
  const dynamicTintIntensity = useUiStore((s) => s.dynamicTintIntensity);
  const performanceMode = useUiStore((s) => s.performanceMode);
  const efficiencyActive = useUiStore((s) => s.efficiencyActive);
  const isLowPowerMode = useUiStore((s) => s.isLowPowerMode);

  const pastelTheme = usePlayerStore((s) => s.pastelTheme);
  const artworkKey = usePlayerStore((s) => s.pastelArtworkKey) ?? '__default__';

  if (performanceMode || efficiencyActive || isLowPowerMode || !dynamicTintEnabled || dynamicTintIntensity <= 0) {
    return null;
  }

  const dark = isDarkTheme(theme);
  const [orb1, orb2, orb3] = dark ? pastelTheme.darkOrbs : pastelTheme.lightOrbs;
  const rawOpacity = Math.max(0, Math.min(1, dynamicTintIntensity / 100));
  const masterOpacity = theme === 'glass-dark' ? rawOpacity * 0.62 : rawOpacity;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
      style={{ opacity: masterOpacity }}
    >
      <AnimatePresence mode="sync">
        <motion.div
          key={`${artworkKey}-${dark ? 'd' : 'l'}`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 1.1, ease: 'easeInOut' }}
          className="absolute inset-0"
        >
          {/* Primary Orb — Top Left */}
          <div
            className="rz-orb-1 absolute -left-[12%] -top-[16%] h-[62%] w-[56%] rounded-full blur-[88px]"
            style={{
              background: `radial-gradient(circle at 45% 45%, ${orb1} 0%, transparent 72%)`,
            }}
          />

          {/* Secondary Orb — Top Right / Mid */}
          <div
            className="rz-orb-2 absolute -right-[10%] top-[12%] h-[58%] w-[52%] rounded-full blur-[96px]"
            style={{
              background: `radial-gradient(circle at 50% 50%, ${orb2} 0%, transparent 72%)`,
            }}
          />

          {/* Tertiary Orb — Bottom Center */}
          <div
            className="rz-orb-3 absolute -bottom-[18%] left-[22%] h-[56%] w-[58%] rounded-full blur-[92px]"
            style={{
              background: `radial-gradient(circle at 50% 50%, ${orb3} 0%, transparent 72%)`,
            }}
          />
        </motion.div>
      </AnimatePresence>
    </div>
  );
};
