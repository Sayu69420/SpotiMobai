import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import {
  parseBridgeHealthResponse,
  parseLavalinkInfoResponse,
  verifyBridgeHealth,
  verifyLavalinkInfo,
} from '../electron/readinessGate.js';

describe('Strict Lavalink Readiness Gate (parseLavalinkInfoResponse & parseBridgeHealthResponse)', () => {
  it('accepts valid Lavalink v4 /v4/info semver object with loaded sourceManagers', () => {
    const res = parseLavalinkInfoResponse({
      version: { semver: '4.1.1', major: 4, minor: 1, patch: 1 },
      sourceManagers: ['youtube', 'soundcloud', 'http', 'local'],
    });
    assert.equal(res.ok, true);
    assert.equal(res.version, '4.1.1');
    assert.deepEqual(res.sourceManagers, ['youtube', 'soundcloud', 'http', 'local']);
  });

  it('supports numeric major/minor/patch or string version fallback', () => {
    const numeric = parseLavalinkInfoResponse({
      version: { major: 4, minor: 0, patch: 8 },
      sourceManagers: ['youtube'],
    });
    assert.equal(numeric.ok, true);
    assert.equal(numeric.version, '4.0.8');

    const strVer = parseLavalinkInfoResponse({
      version: '4.2.0',
      sourceManagers: ['http'],
    });
    assert.equal(strVer.ok, true);
    assert.equal(strVer.version, '4.2.0');
  });

  it('rejects /v4/info responses with empty sourceManagers, missing version, or invalid JSON', () => {
    const emptySources = parseLavalinkInfoResponse({
      version: { semver: '4.1.1' },
      sourceManagers: [],
    });
    assert.equal(emptySources.ok, false);
    assert.match(emptySources.reason ?? '', /zero loaded audio sourceManagers/i);

    const noVersion = parseLavalinkInfoResponse({
      sourceManagers: ['youtube'],
    });
    assert.equal(noVersion.ok, false);

    const badPayload = parseLavalinkInfoResponse(null);
    assert.equal(badPayload.ok, false);
  });

  it('requires BOTH ok === true AND lavalinkConnected === true in /api/health', () => {
    const ready = parseBridgeHealthResponse({
      ok: true,
      lavalinkConnected: true,
      lavalinkStatus: 'connected',
    });
    assert.equal(ready.ok, true);
    assert.equal(ready.lavalinkConnected, true);

    const bridgeOnly = parseBridgeHealthResponse({
      ok: true,
      lavalinkConnected: false,
      lavalinkStatus: 'connecting',
    });
    assert.equal(bridgeOnly.ok, true);
    assert.equal(bridgeOnly.lavalinkConnected, false);
    assert.match(bridgeOnly.reason ?? '', /waiting for Lavalink/i);

    const down = parseBridgeHealthResponse({
      ok: false,
      lavalinkConnected: true,
    });
    assert.equal(down.ok, false);
    assert.equal(down.lavalinkConnected, false);
  });

  it('enforces authenticated HTTP 200 checks in verifyLavalinkInfo and verifyBridgeHealth', async () => {
    let mode: 'ready' | 'empty-sources' | 'health-disconnected' = 'ready';
    const expectedSecret = 'super-secret-lavalink-key';

    const server = http.createServer((req, res) => {
      if (req.url === '/v4/info') {
        if (req.headers.authorization !== expectedSecret) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: { semver: '4.1.1' },
            sourceManagers: mode === 'empty-sources' ? [] : ['youtube', 'http'],
          }),
        );
        return;
      }

      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            lavalinkConnected: mode !== 'health-disconnected',
            lavalinkStatus: mode === 'health-disconnected' ? 'connecting' : 'connected',
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      // Wrong password must fail Gate 2 with 401
      const unauth = await verifyLavalinkInfo('127.0.0.1', port, 'wrong-password', 1500);
      assert.equal(unauth.ok, false);
      assert.equal(unauth.httpStatus, 401);

      // Empty sourceManagers must fail Gate 2 even with HTTP 200
      mode = 'empty-sources';
      const empty = await verifyLavalinkInfo('127.0.0.1', port, expectedSecret, 1500);
      assert.equal(empty.ok, false);
      assert.equal(empty.httpStatus, 200);

      // Valid Gate 2 + disconnected Gate 3
      mode = 'health-disconnected';
      const gate2 = await verifyLavalinkInfo('127.0.0.1', port, expectedSecret, 1500);
      assert.equal(gate2.ok, true);
      assert.equal(gate2.version, '4.1.1');

      const gate3Fail = await verifyBridgeHealth(`http://127.0.0.1:${port}/api/health`, 1500);
      assert.equal(gate3Fail.ok, true);
      assert.equal(gate3Fail.lavalinkConnected, false);

      // Both gates ready
      mode = 'ready';
      const gate3Pass = await verifyBridgeHealth(`http://127.0.0.1:${port}/api/health`, 1500);
      assert.equal(gate3Pass.ok, true);
      assert.equal(gate3Pass.lavalinkConnected, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
