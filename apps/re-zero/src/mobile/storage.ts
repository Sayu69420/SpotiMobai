const PREFIX = 'SpotiMobai-mobile:';

function getStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    // ignore
  }
  try {
    if (typeof globalThis !== 'undefined' && (globalThis as { localStorage?: Storage }).localStorage) {
      return (globalThis as { localStorage?: Storage }).localStorage!;
    }
  } catch {
    // ignore
  }
  return null;
}

const memoryFallback = new Map<string, string>();

export function storeGetJson<T>(key: string, fallback: T): T {
  const storage = getStorage();
  try {
    const raw = storage ? storage.getItem(PREFIX + key) : memoryFallback.get(PREFIX + key) ?? null;
    if (raw === null || raw === undefined) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function storeSetJson(key: string, value: unknown): void {
  const raw = JSON.stringify(value);
  const storage = getStorage();
  try {
    if (storage) {
      storage.setItem(PREFIX + key, raw);
      return;
    }
  } catch (err) {
    console.warn('[SpotiMobai-mobile] localStorage write failed', key, err);
  }
  memoryFallback.set(PREFIX + key, raw);
}

export function storeRemove(key: string): void {
  const storage = getStorage();
  try {
    if (storage) storage.removeItem(PREFIX + key);
  } catch {
    // ignore
  }
  memoryFallback.delete(PREFIX + key);
}
