import React from 'react';

interface SolidIconProps {
  size?: number;
  className?: string;
}

export const SolidHomeIcon: React.FC<SolidIconProps> = ({ size = 18, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M11.14 2.74a1.5 1.5 0 0 1 1.72 0l8 5.6A1.5 1.5 0 0 1 21.5 9.57V19.5a2 2 0 0 1-2 2h-4.75a.75.75 0 0 1-.75-.75v-5.25a2 2 0 0 0-4 0v5.25a.75.75 0 0 1-.75.75H4.5a2 2 0 0 1-2-2V9.57a1.5 1.5 0 0 1 .64-1.23l8-5.6Z" />
  </svg>
);

export const SolidSearchIcon: React.FC<SolidIconProps> = ({ size = 18, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M10.5 3a7.5 7.5 0 1 0 4.65 13.38l4.23 4.24a1.25 1.25 0 0 0 1.77-1.77l-4.24-4.23A7.5 7.5 0 0 0 10.5 3Zm-5 7.5a5 5 0 1 1 10 0 5 5 0 0 1-10 0Z"
    />
  </svg>
);

export const SolidLibraryIcon: React.FC<SolidIconProps> = ({ size = 18, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M5 3.5A2.5 2.5 0 0 1 7.5 1h9A2.5 2.5 0 0 1 19 3.5v17.2a1 1 0 0 1-1.54.84L12 18.02l-5.46 3.52A1 1 0 0 1 5 20.7V3.5Z" />
  </svg>
);

export const SolidSettingsIcon: React.FC<SolidIconProps> = ({ size = 18, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M10.33 2.4a1.75 1.75 0 0 1 3.34 0l.37 1.23a7.8 7.8 0 0 1 1.66.69l1.15-.61a1.75 1.75 0 0 1 2.36 2.36l-.61 1.15c.29.52.52 1.08.69 1.66l1.23.37a1.75 1.75 0 0 1 0 3.34l-1.23.37a7.8 7.8 0 0 1-.69 1.66l.61 1.15a1.75 1.75 0 0 1-2.36 2.36l-1.15-.61c-.52.29-1.08.52-1.66.69l-.37 1.23a1.75 1.75 0 0 1-3.34 0l-.37-1.23a7.8 7.8 0 0 1-1.66-.69l-1.15.61a1.75 1.75 0 0 1-2.36-2.36l.61-1.15a7.8 7.8 0 0 1-.69-1.66l-1.23-.37a1.75 1.75 0 0 1 0-3.34l1.23-.37c.17-.58.4-1.14.69-1.66l-.61-1.15a1.75 1.75 0 0 1 2.36-2.36l1.15.61c.52-.29 1.08-.52 1.66-.69l.37-1.23ZM12 8.75a3.25 3.25 0 1 0 0 6.5 3.25 3.25 0 0 0 0-6.5Z"
    />
  </svg>
);

export const SolidPlayIcon: React.FC<SolidIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M6.5 4.94c0-1.17 1.28-1.89 2.28-1.28l11.2 6.86a1.5 1.5 0 0 1 0 2.56l-11.2 6.86A1.5 1.5 0 0 1 6.5 18.66V4.94Z" />
  </svg>
);

export const SolidKeyboardIcon: React.FC<SolidIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M4.5 5A2.5 2.5 0 0 0 2 7.5v9A2.5 2.5 0 0 0 4.5 19h15a2.5 2.5 0 0 0 2.5-2.5v-9A2.5 2.5 0 0 0 19.5 5h-15ZM6 9h2v2H6V9Zm4 0h2v2h-2V9Zm4 0h2v2h-2V9Zm4 0h2v2h-2V9ZM6 13h2v2H6v-2Zm4 0h6v2h-6v-2Zm8 0h2v2h-2v-2Z"
    />
  </svg>
);

export const SolidPaletteIcon: React.FC<SolidIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M12 2.5C6.75 2.5 2.5 6.75 2.5 12c0 4.9 3.7 8.92 8.46 9.44 1.32.14 2.41-.89 2.41-2.21 0-.54-.21-1.04-.55-1.42-.33-.37-.53-.85-.53-1.38 0-1.12.91-2.03 2.03-2.03h2.18c2.76 0 5-2.24 5-5 0-4.08-4.25-6.9-9.5-6.9ZM7.25 11.5a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Zm3-3.5a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Zm4.5 0a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Zm3 3.5a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Z"
    />
  </svg>
);

export const SolidDesktopIcon: React.FC<SolidIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M4.5 3.5A2.5 2.5 0 0 0 2 6v9a2.5 2.5 0 0 0 2.5 2.5H11v2H8a1 1 0 1 0 0 2h8a1 1 0 1 0 0-2h-3v-2h6.5A2.5 2.5 0 0 0 22 15V6a2.5 2.5 0 0 0-2.5-2.5h-15Z" />
  </svg>
);

export const SolidRemoteIcon: React.FC<SolidIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M12 4.5c3.82 0 7.28 1.55 9.78 4.05a1.1 1.1 0 0 1-1.56 1.56A11.58 11.58 0 0 0 12 6.7c-3.2 0-6.1 1.3-8.22 3.41a1.1 1.1 0 1 1-1.56-1.56A13.78 13.78 0 0 1 12 4.5Zm0 4.4c2.6 0 4.96 1.05 6.67 2.76a1.1 1.1 0 1 1-1.56 1.56A7.2 7.2 0 0 0 12 11.1c-2 0-3.81.81-5.11 2.12a1.1 1.1 0 1 1-1.56-1.56A9.38 9.38 0 0 1 12 8.9Zm0 4.4c1.38 0 2.64.56 3.55 1.47a1.1 1.1 0 1 1-1.56 1.56 2.82 2.82 0 0 0-3.98 0 1.1 1.1 0 1 1-1.56-1.56A5 5 0 0 1 12 13.3Zm0 4.45a1.65 1.65 0 1 1 0 3.3 1.65 1.65 0 0 1 0-3.3Z" />
  </svg>
);

export const SolidDatabaseIcon: React.FC<SolidIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M12 2.5c-4.7 0-8.5 1.46-8.5 3.25S7.3 9 12 9s8.5-1.46 8.5-3.25S16.7 2.5 12 2.5Zm-8.5 5.42v4.33C3.5 14.04 7.3 15.5 12 15.5s8.5-1.46 8.5-3.25V7.92c-1.88 1.24-5 1.98-8.5 1.98s-6.62-.74-8.5-1.98Zm0 6.5v3.83c0 1.79 3.8 3.25 8.5 3.25s8.5-1.46 8.5-3.25v-3.83c-1.88 1.24-5 1.98-8.5 1.98s-6.62-.74-8.5-1.98Z" />
  </svg>
);

export const SolidActivityIcon: React.FC<SolidIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M9.1 3.7a1.15 1.15 0 0 1 2.2.15l2.77 12.2 1.87-4.54a1.15 1.15 0 0 1 1.06-.71H21a1.15 1.15 0 1 1 0 2.3h-3.23l-2.96 7.18a1.15 1.15 0 0 1-2.18-.18L9.86 7.9 8 12.39a1.15 1.15 0 0 1-1.06.71H3a1.15 1.15 0 1 1 0-2.3h3.17L9.1 3.7Z" />
  </svg>
);

export const SolidInfoIcon: React.FC<SolidIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm0 4.25a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5Zm-1.1 4.25a1.1 1.1 0 0 1 2.2 0v5.5a1.1 1.1 0 1 1-2.2 0V11Z"
    />
  </svg>
);
