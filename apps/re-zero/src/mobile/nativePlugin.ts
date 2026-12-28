import { registerPlugin } from '@capacitor/core';

/** Upstream stream resolution handed to the native loopback proxy (Kotlin). */
export interface NativeStreamInfo {
  url: string;
  userAgent: string;
  headers?: Record<string, string> | null;
  contentType: string;
  codec: string | null;
  bitrateKbps: number | null;
  sampleRate: number | null;
  itag: number | null;
  loudnessDb: number | null;
  contentLength: number | null;
  isHls: boolean;
  sourceProvider: string | null;
  expiresAt: number | null;
}

export interface NativeRuntimeInfo {
  baseUrl: string;
  host: string;
  port: number;
  token: string;
  engine?: string;
}

export interface NativeLiveBgResult {
  ok?: boolean;
  active?: boolean;
  canceled?: boolean;
  error?: string;
  fileName?: string;
  mime?: string;
  mediaType?: 'image' | 'video';
  sizeBytes?: number;
  updatedAtMs?: number;
  animated?: boolean;
  url?: string;
}

export interface NativeRustEngineInfo {
  engine: string;
  version?: string;
  port?: number;
  uptimeMs?: number;
  activeStreams?: number;
  streamCacheEntries?: number;
  hlsCacheBytes?: number;
  hlsCacheEntries?: number;
  liveBgFileName?: string | null;
  liveBgBytes?: number;
  totalBytesProxied?: number;
}

export interface NativeNowPlayingPayload {
  title: string;
  artist: string;
  album: string;
  artworkUrl: string | null;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  playbackRate: number;
  hasTrack: boolean;
}

export interface NativeLocalAudioFile {
  id: string;
  filename: string;
  relativePath: string;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number;
  format: 'mp3' | 'flac' | 'wav' | 'ogg';
  sizeBytes: number;
  artworkUrl: string | null;
}

export interface NativeLocalScanResult {
  files: NativeLocalAudioFile[];
  musicDir: string | null;
}

export interface ReZeroNativePlugin {
  /** Starts (idempotently) the loopback streaming proxy and returns its runtime endpoint. */
  getRuntimeInfo(): Promise<NativeRuntimeInfo>;
  /** Completes an on-demand stream resolution request issued by the native proxy. */
  resolveStreamResult(options: {
    requestId: string;
    ok: boolean;
    stream?: NativeStreamInfo | null;
    errorCode?: string | null;
    errorMessage?: string | null;
  }): Promise<void>;
  /** Downloads an image natively (bypassing WebView CORS) and returns a data URL. */
  fetchImageDataUrl(options: { url: string }): Promise<{ dataUrl: string | null }>;
  /** Updates the foreground playback notification + MediaSession. */
  updateNowPlaying(options: NativeNowPlayingPayload): Promise<void>;
  /** Asks Android 13+ for the notification permission (no-op elsewhere). */
  requestNotificationsPermission(): Promise<void>;
  openExternal(options: { url: string }): Promise<void>;
  setTheme(options: { theme: string }): Promise<void>;
  moveToBackground(): Promise<void>;
  /** Opens the Android folder picker for the local music library. */
  pickMusicFolder(): Promise<{
    cancelled?: boolean;
    musicDir?: string | null;
    name?: string | null;
  }>;
  /** Scans the chosen Android folder for local audio files (cached unless force is true). */
  scanLocalFiles(options?: { force?: boolean }): Promise<NativeLocalScanResult>;
  /** Opens Android SAF picker for a live video/animated/static background imported into Rust storage. */
  pickLiveBackground(): Promise<NativeLiveBgResult>;
  /** Reads active Live BG metadata and its current loopback URL from Rust storage. */
  getLiveBackground(): Promise<NativeLiveBgResult>;
  /** Deletes the active Live BG from Rust native storage. */
  clearLiveBackground(): Promise<{ ok: boolean }>;
  /** Reads live telemetry from the Rust native core. */
  getRustEngineInfo(): Promise<NativeRustEngineInfo>;
}

/** Native bridge registered in MainActivity.kt. Only call when running natively. */
export const ReZeroNative = registerPlugin<ReZeroNativePlugin>('ReZeroNative');
