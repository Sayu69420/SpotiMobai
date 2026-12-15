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
}

/** Native bridge registered in MainActivity.kt. Only call when running natively. */
export const ReZeroNative = registerPlugin<ReZeroNativePlugin>('ReZeroNative');
