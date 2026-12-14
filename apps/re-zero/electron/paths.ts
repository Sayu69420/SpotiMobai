import path from 'node:path';

export interface AppPaths {
  isPortable: boolean;
  dataDir: string;
  sessionDataDir: string;
  prefsPath: string;
  backgroundsDir: string;
  mediaCacheDir: string;
  artworkCacheDir: string;
  dbPath: string;
  lavalinkSecretPath: string;
  logPath: string;
  pidDir: string;
}

export interface ResolveAppPathsOptions {
  portableDir?: string | null;
  defaultUserDataDir: string;
}

/**
 * Pure, testable central path resolver for both Installer (%APPDATA%\Spotibai)
 * and zero-trace Portable mode (<PORTABLE_EXECUTABLE_DIR>\data).
 */
export function resolveAppPaths(options: ResolveAppPathsOptions): AppPaths {
  const portable = options.portableDir?.trim() || '';
  const isPortable = portable.length > 0;
  const dataDir = isPortable
    ? path.join(path.resolve(portable), 'data')
    : path.resolve(options.defaultUserDataDir);

  const mediaCacheDir = path.join(dataDir, 'media-cache');

  return {
    isPortable,
    dataDir,
    sessionDataDir: path.join(dataDir, 'chromium'),
    prefsPath: path.join(dataDir, 're-zero-prefs.json'),
    backgroundsDir: path.join(dataDir, 'backgrounds'),
    mediaCacheDir,
    artworkCacheDir: path.join(mediaCacheDir, 'artwork'),
    dbPath: path.join(dataDir, 'kaijin.db'),
    lavalinkSecretPath: path.join(dataDir, 'lavalink-secret.json'),
    logPath: path.join(dataDir, 'spotibai-backend.log'),
    pidDir: dataDir,
  };
}
