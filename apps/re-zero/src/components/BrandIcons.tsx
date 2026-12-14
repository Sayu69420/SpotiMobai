import React from 'react';
import type { SearchFilterSource, SearchSource } from '@kaijin-re-zero/shared';

interface IconProps {
  size?: number;
  className?: string;
}

/** Balanced 4-node grid mark representing all music sources */
export const AllSourcesMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <rect x="3" y="3" width="8" height="8" rx="2.2" />
    <rect x="13" y="3" width="8" height="8" rx="2.2" opacity="0.72" />
    <rect x="3" y="13" width="8" height="8" rx="2.2" opacity="0.72" />
    <rect x="13" y="13" width="8" height="8" rx="2.2" />
  </svg>
);

/** Authentic YouTube rounded play rectangle */
export const YouTubeMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M23.5 6.2a3.01 3.01 0 0 0-2.12-2.13C19.51 3.55 12 3.55 12 3.55s-7.51 0-9.38.52A3.01 3.01 0 0 0 .5 6.2 31.3 31.3 0 0 0 0 12a31.3 31.3 0 0 0 .5 5.8 3.01 3.01 0 0 0 2.12 2.13c1.87.52 9.38.52 9.38.52s7.51 0 9.38-.52a3.01 3.01 0 0 0 2.12-2.13A31.3 31.3 0 0 0 24 12a31.3 31.3 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.27 3.6-6.27 3.6Z" />
  </svg>
);

/** Authentic YouTube Music circular ring + play triangle */
export const YouTubeMusicMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2Zm0 16.5A6.5 6.5 0 1 1 18.5 12 6.51 6.51 0 0 1 12 18.5Zm0-11.75A5.25 5.25 0 1 0 17.25 12 5.26 5.26 0 0 0 12 6.75ZM9.8 14.9V9.1l5 2.9-5 2.9Z" />
  </svg>
);

/** Authentic Spotify three-arc mark */
export const SpotifyMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2Zm4.59 14.42a.75.75 0 0 1-1.03.25c-2.82-1.72-6.37-2.11-10.55-1.15a.75.75 0 1 1-.33-1.46c4.58-1.05 8.5-.6 11.66 1.33.35.22.46.68.25 1.03Zm1.22-2.72a.94.94 0 0 1-1.29.31c-3.23-1.98-8.15-2.56-11.97-1.4a.94.94 0 1 1-.55-1.8c4.37-1.33 9.79-.68 13.5 1.6.44.27.58.85.31 1.29Zm.11-2.83C14.05 8.57 7.66 8.36 3.96 9.48a1.12 1.12 0 1 1-.65-2.15c4.25-1.29 11.31-1.04 15.76 1.6a1.12 1.12 0 1 1-1.15 1.94Z" />
  </svg>
);

/** Authentic SoundCloud waveform cloud mark */
export const SoundCloudMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M11.6 7.5c.4-.15.85-.23 1.32-.23 2.02 0 3.68 1.56 3.84 3.55.3-.1.63-.16.97-.16 1.8 0 3.27 1.46 3.27 3.27 0 1.8-1.46 3.27-3.27 3.27h-6.13a.6.6 0 0 1-.6-.6V8.06c0-.25.15-.48.6-.56ZM9.2 8.7c.33 0 .6.27.6.6v7.3a.6.6 0 0 1-1.2 0V9.3c0-.33.27-.6.6-.6Zm-2.1 1.5c.33 0 .6.27.6.6v5.8a.6.6 0 0 1-1.2 0v-5.8c0-.33.27-.6.6-.6Zm-2.1 1.6c.33 0 .6.27.6.6v4.2a.6.6 0 0 1-1.2 0v-4.2c0-.33.27-.6.6-.6Zm-2.1 1.4c.33 0 .6.27.6.6v2.8a.6.6 0 0 1-1.2 0v-2.8c0-.33.27-.6.6-.6Z" />
  </svg>
);

/** Clean desktop / headphones mark for This PC local audio */
export const LocalPcMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M12 3a9 9 0 0 0-9 9v5a3 3 0 0 0 3 3h1a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2H5.07A7.002 7.002 0 0 1 18.93 12H17a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1a3 3 0 0 0 3-3v-5a9 9 0 0 0-9-9Z" />
  </svg>
);

/** Subtle hue-tinted brand badge classes meeting WCAG AA contrast in Light & Dark modes */
export function getSourceBadgeClass(source: SearchSource): string {
  switch (source) {
    case 'spotify':
      return 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/14 dark:text-emerald-300';
    case 'soundcloud':
      return 'bg-orange-500/12 text-orange-700 dark:bg-orange-400/14 dark:text-orange-300';
    case 'ytmusic':
    case 'youtube':
      return 'bg-rose-500/10 text-rose-700 dark:bg-rose-400/14 dark:text-rose-300';
    case 'local':
      return 'bg-sky-500/10 text-sky-700 dark:bg-sky-400/14 dark:text-sky-300';
    default:
      return 'bg-black/[0.05] text-[#4B4B52] dark:bg-white/[0.09] dark:text-[#C4C4CC]';
  }
}

export const SourceBrandMark: React.FC<{
  source: SearchFilterSource;
  size?: number;
  className?: string;
}> = ({ source, size = 13, className }) => {
  switch (source) {
    case 'all':
      return <AllSourcesMark size={size} className={className} />;
    case 'ytmusic':
      return <YouTubeMusicMark size={size} className={className} />;
    case 'youtube':
      return <YouTubeMark size={size} className={className} />;
    case 'spotify':
      return <SpotifyMark size={size} className={className} />;
    case 'soundcloud':
      return <SoundCloudMark size={size} className={className} />;
    case 'local':
      return <LocalPcMark size={size} className={className} />;
    default:
      return <YouTubeMusicMark size={size} className={className} />;
  }
};
