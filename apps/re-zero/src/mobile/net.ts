/** Combines an optional caller AbortSignal with a timeout signal (safe on older WebViews). */
export function withTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  const onTimeout = () => controller.abort(timeoutSignal.reason);
  if (signal.aborted) controller.abort(signal.reason);
  else signal.addEventListener('abort', onAbort, { once: true });
  if (timeoutSignal.aborted) controller.abort(timeoutSignal.reason);
  else timeoutSignal.addEventListener('abort', onTimeout, { once: true });
  return controller.signal;
}

export function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    reason.name = 'AbortError';
    return reason;
  }
  const err = new Error(typeof reason === 'string' ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

export function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

// --- CORS-free fetch through the loopback proxy (native) / Vite dev middleware ---
//
// The WebView is subject to CORS, and the music providers (YouTube, SoundCloud,
// Spotify, LRCLIB) do not send permissive CORS headers. The desktop app performed
// these calls in the Electron main process; on Android we relay them through the
// native loopback proxy instead (POST /api/fetch), which is not CORS-constrained.

let fetchProxyBase: string | null = null;

/** Points mobileFetch at the loopback proxy (native) or the Vite dev origin. */
export function setMobileFetchProxyBase(base: string | null): void {
  fetchProxyBase = base ? base.replace(/\/+$/, '') : null;
}

export function getMobileFetchProxyBase(): string | null {
  return fetchProxyBase;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

interface ProxyFetchResponse {
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
  error?: { code?: string; message?: string };
}

/**
 * fetch() replacement for the in-WebView mobile engine. Absolute http(s) requests are relayed
 * through the loopback proxy when one is configured; everything else uses the normal fetch.
 */
export async function mobileFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : (input as Request).url;
  if (!fetchProxyBase || !/^https?:\/\//i.test(url)) {
    return fetch(input as RequestInfo, init);
  }
  if (init?.signal?.aborted) throw makeAbortError(init.signal.reason);

  const headers: Record<string, string> = {};
  const sourceHeaders =
    init?.headers ?? (typeof input === 'object' && !(input instanceof URL) ? (input as Request).headers : undefined);
  if (sourceHeaders) new Headers(sourceHeaders).forEach((value, key) => (headers[key] = value));

  let body: string | undefined;
  const rawBody = init?.body;
  if (typeof rawBody === 'string') body = rawBody;
  else if (rawBody instanceof URLSearchParams) body = rawBody.toString();
  else if (rawBody != null) body = String(rawBody);

  const res = await fetch(`${fetchProxyBase}/api/fetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, method: init?.method ?? 'GET', headers, body }),
    signal: init?.signal,
  });
  if (!res.ok) {
    throw new Error(`Mobile fetch proxy failed (HTTP ${res.status})`);
  }
  const data = (await res.json()) as ProxyFetchResponse;
  if (data.error) {
    throw new Error(data.error.message || 'Mobile fetch proxy failed');
  }
  const nullBody = data.status === 204 || data.status === 205 || data.status === 304;
  const bytes = nullBody ? null : base64ToBytes(data.bodyBase64);
  const bodyBuffer =
    bytes === null
      ? null
      : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  return new Response(bodyBuffer, {
    status: data.status,
    headers: data.headers,
  });
}

