/**
 * Lightweight mobile-mode detection (no heavy imports) so main.tsx can decide
 * whether to lazily load the in-WebView mobile engine runtime.
 */

interface CapacitorGlobalLike {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  platform?: string;
}

export function getCapacitorGlobal(): CapacitorGlobalLike | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { Capacitor?: CapacitorGlobalLike }).Capacitor;
}

export function isNativeCapacitor(): boolean {
  if (typeof window !== 'undefined') {
    const w = window as unknown as {
      androidBridge?: unknown;
      webkit?: { messageHandlers?: unknown };
    };
    // Capacitor injects these JS interfaces before the page scripts run, so they are a
    // reliable synchronous native marker even if window.Capacitor is not ready yet.
    if (w.androidBridge) return true;
    if (w.webkit?.messageHandlers) return true;
  }
  const cap = getCapacitorGlobal();
  if (!cap) return false;
  try {
    if (typeof cap.isNativePlatform === 'function') return Boolean(cap.isNativePlatform());
    if (typeof cap.getPlatform === 'function') {
      const platform = cap.getPlatform();
      return platform === 'android' || platform === 'ios';
    }
    return cap.platform === 'android' || cap.platform === 'ios';
  } catch {
    return false;
  }
}

const MOBILE_MODE_STORAGE_KEY = 'SpotiMobai-mobile-mode';

/**
 * Mobile mode is enabled when:
 *  - running inside the Capacitor native shell, or
 *  - explicitly requested with `?mobile=1` (browser dev/testing; sticky per-tab via sessionStorage).
 */
export function detectMobileMode(): boolean {
  if (typeof window === 'undefined') return false;
  if (isNativeCapacitor()) return true;
  if (
    !('__TAURI_INTERNALS__' in window) &&
    typeof navigator !== 'undefined' &&
    /\bAndroid\b/i.test(navigator.userAgent || '')
  ) {
    return true;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const flag = params.get('mobile');
    if (flag === '1' || flag === 'true') {
      try {
        window.sessionStorage.setItem(MOBILE_MODE_STORAGE_KEY, '1');
      } catch {
        // ignore storage errors
      }
      return true;
    }
    if (flag === '0' || flag === 'false') {
      try {
        window.sessionStorage.removeItem(MOBILE_MODE_STORAGE_KEY);
      } catch {
        // ignore
      }
      return false;
    }
    if (window.sessionStorage.getItem(MOBILE_MODE_STORAGE_KEY) === '1') return true;
  } catch {
    // ignore
  }
  return false;
}

/** True when running inside the Pure Rust + Tauri v2 desktop shell. */
export function isTauriDesktop(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
  return Boolean(w.__TAURI_INTERNALS__);
}

/** True when running on an embedded Rust core (Android Capacitor or Windows Tauri v2). */
export function isEmbeddedRustRuntime(): boolean {
  return isNativeCapacitor() || isTauriDesktop();
}

/** True when the renderer is currently running in mobile mode (set by installMobileRuntime). */
export function isMobileRuntime(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement.classList.contains('rz-mobile');
}
