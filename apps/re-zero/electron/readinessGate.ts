export interface LavalinkInfoCheckResult {
  ok: boolean;
  version: string | null;
  sourceManagers: string[];
  httpStatus?: number;
  reason?: string;
}

export interface BridgeHealthCheckResult {
  ok: boolean;
  lavalinkConnected: boolean;
  lavalinkStatus?: string | null;
  httpStatus?: number;
  reason?: string;
}

export function parseLavalinkInfoResponse(payload: unknown): LavalinkInfoCheckResult {
  if (!payload || typeof payload !== 'object') {
    return {
      ok: false,
      version: null,
      sourceManagers: [],
      reason: 'Invalid JSON payload from Lavalink /v4/info.',
    };
  }
  const record = payload as Record<string, unknown>;
  let version: string | null = null;
  if (typeof record.version === 'string' && record.version.trim().length > 0) {
    version = record.version.trim();
  } else if (record.version && typeof record.version === 'object') {
    const verObj = record.version as Record<string, unknown>;
    if (typeof verObj.semver === 'string' && verObj.semver.trim().length > 0) {
      version = verObj.semver.trim();
    } else if (typeof verObj.major === 'number' && Number.isFinite(verObj.major)) {
      const minor =
        typeof verObj.minor === 'number' && Number.isFinite(verObj.minor) ? verObj.minor : 0;
      const patch =
        typeof verObj.patch === 'number' && Number.isFinite(verObj.patch) ? verObj.patch : 0;
      version = `${verObj.major}.${minor}.${patch}`;
    }
  }

  if (!version) {
    return {
      ok: false,
      version: null,
      sourceManagers: [],
      reason: 'Lavalink /v4/info response is missing a valid version.',
    };
  }

  const rawSources = Array.isArray(record.sourceManagers) ? record.sourceManagers : [];
  const sourceManagers = rawSources
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());

  if (sourceManagers.length === 0) {
    return {
      ok: false,
      version,
      sourceManagers: [],
      reason: 'Lavalink /v4/info reported zero loaded audio sourceManagers.',
    };
  }

  return { ok: true, version, sourceManagers };
}

export function parseBridgeHealthResponse(payload: unknown): BridgeHealthCheckResult {
  if (!payload || typeof payload !== 'object') {
    return {
      ok: false,
      lavalinkConnected: false,
      reason: 'Invalid JSON payload from backend /api/health.',
    };
  }
  const record = payload as Record<string, unknown>;
  const ok = record.ok === true;
  const lavalinkConnected = record.lavalinkConnected === true;
  const lavalinkStatus = typeof record.lavalinkStatus === 'string' ? record.lavalinkStatus : null;

  if (!ok) {
    return {
      ok: false,
      lavalinkConnected: false,
      lavalinkStatus,
      reason: 'Local audio bridge /api/health returned ok !== true.',
    };
  }

  if (!lavalinkConnected) {
    return {
      ok: true,
      lavalinkConnected: false,
      lavalinkStatus,
      reason: `Local audio bridge is online, waiting for Lavalink connection (${lavalinkStatus ?? 'connecting'}).`,
    };
  }

  return { ok: true, lavalinkConnected: true, lavalinkStatus };
}

export async function verifyLavalinkInfo(
  host: string,
  port: number,
  password: string,
  timeoutMs = 2500,
): Promise<LavalinkInfoCheckResult> {
  const url = `http://${host}:${port}/v4/info`;
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: password,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      const reason =
        res.status === 401 || res.status === 403
          ? `Lavalink rejected authorization password (HTTP ${res.status}).`
          : `Lavalink /v4/info returned HTTP ${res.status}.`;
      return {
        ok: false,
        version: null,
        sourceManagers: [],
        httpStatus: res.status,
        reason,
      };
    }
    const json: unknown = await res.json();
    const parsed = parseLavalinkInfoResponse(json);
    return { ...parsed, httpStatus: res.status };
  } catch (err) {
    return {
      ok: false,
      version: null,
      sourceManagers: [],
      reason: err instanceof Error ? err.message : 'Unable to reach Lavalink /v4/info.',
    };
  }
}

export async function verifyBridgeHealth(
  healthUrl: string,
  timeoutMs = 2500,
): Promise<BridgeHealthCheckResult> {
  try {
    const res = await fetch(healthUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      return {
        ok: false,
        lavalinkConnected: false,
        httpStatus: res.status,
        reason: `Local audio bridge /api/health returned HTTP ${res.status}.`,
      };
    }
    const json: unknown = await res.json();
    const parsed = parseBridgeHealthResponse(json);
    return { ...parsed, httpStatus: res.status };
  } catch (err) {
    return {
      ok: false,
      lavalinkConnected: false,
      reason: err instanceof Error ? err.message : 'Unable to reach local audio bridge /api/health.',
    };
  }
}
