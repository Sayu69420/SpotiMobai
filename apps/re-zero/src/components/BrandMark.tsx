import React from 'react';
import SpotiMobaiLogo from '@/assets/SpotiMobai-logo.png';

interface BrandMarkProps {
  className?: string;
  size?: number;
}

export const BrandMark: React.FC<BrandMarkProps> = ({ className = '', size = 40 }) => {
  return (
    <div
      style={{ width: size, height: size }}
      aria-label="SpotiMobai"
      className={`relative aspect-square shrink-0 overflow-hidden rounded-xl shadow-[0_4px_14px_-4px_rgba(0,0,0,0.28)] ring-1 ring-inset ring-black/10 dark:ring-white/20 ${className}`}
    >
      <img
        src={SpotiMobaiLogo}
        alt="SpotiMobai"
        draggable={false}
        className="h-full w-full select-none object-cover object-[50%_35%]"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-xl ring-1 ring-inset ring-black/10 dark:ring-white/20"
      />
    </div>
  );
};
