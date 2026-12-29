import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const PROJECT_ID = 'demo-spotibai';
const AUTH_URL = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';
const FS_BASE = `http://127.0.0.1:8085/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

async function signUpEmulator(email, password) {
  const res = await fetch(`${AUTH_URL}/accounts:signUp?key=fake-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  assert.equal(res.status, 200, `Expected 200 from Auth emulator signup, got ${res.status}`);
  return res.json();
}

function toFsValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFsValue) } };
  if (typeof v === 'object') {
    const fields = {};
    for (const [k, val] of Object.entries(v)) {
      fields[k] = toFsValue(val);
    }
    return { mapValue: { fields } };
  }
  throw new Error(`Unsupported value: ${typeof v}`);
}

function toFsDoc(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    fields[k] = toFsValue(v);
  }
  return { fields };
}

async function fsRequest(method, docPath, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${FS_BASE}/${docPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(toFsDoc(body)) : undefined,
  });
}

describe('Spotibai firestore.rules (Emulator Suite)', () => {
  it('allows owner CRUD across all 7 synced document paths and rejects cross-user/unauth/invalid writes', async () => {
    const alice = await signUpEmulator('alice@example.com', 'StrongPass!123');
    const bob = await signUpEmulator('bob@example.com', 'StrongPass!123');
    const now = Date.now();

    const userRoot = {
      uid: alice.localId,
      email: 'alice@example.com',
      displayName: 'Alice',
      avatarColor: '#38BDF8',
      avatarThumbBase64: null,
      schemaVersion: 1,
      createdAt: now,
      updatedAt: now,
      lastDeviceName: 'WIN-DESKTOP',
    };

    // Unauthenticated denied
    assert.equal((await fsRequest('PATCH', `users/${alice.localId}`, { body: userRoot })).status, 403);
    assert.equal((await fsRequest('GET', `users/${alice.localId}`)).status, 403);

    // Owner create & read root
    assert.equal((await fsRequest('PATCH', `users/${alice.localId}`, { token: alice.idToken, body: userRoot })).status, 200);
    assert.equal((await fsRequest('GET', `users/${alice.localId}`, { token: alice.idToken })).status, 200);

    // Cross-user read & write denied
    assert.equal((await fsRequest('GET', `users/${alice.localId}`, { token: bob.idToken })).status, 403);
    assert.equal((await fsRequest('PATCH', `users/${alice.localId}`, { token: bob.idToken, body: userRoot })).status, 403);

    // Immutable createdAt enforced
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}`, {
        token: alice.idToken,
        body: { ...userRoot, createdAt: now + 1000, updatedAt: now + 2000 },
      })).status,
      403,
    );

    // Extra field / oversized displayName / oversized avatarThumbBase64 denied
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}`, {
        token: alice.idToken,
        body: { ...userRoot, role: 'admin' },
      })).status,
      403,
    );
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}`, {
        token: alice.idToken,
        body: { ...userRoot, displayName: 'A'.repeat(33) },
      })).status,
      403,
    );
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}`, {
        token: alice.idToken,
        body: { ...userRoot, avatarThumbBase64: 'x'.repeat(90001) },
      })).status,
      403,
    );

    // Valid preferences + reject machine-local musicDir
    const prefs = {
      theme: 'glass-dark',
      windowOpacity: 88,
      blurIntensity: 12,
      dynamicTintEnabled: true,
      dynamicTintIntensity: 65,
      texturePreset: 'none',
      textureIntensity: 35,
      bgDisplayDefaults: { positionX: 50, positionY: 50, zoom: 100 },
      crossfadeEnabled: false,
      crossfadeDurationSec: 4,
      loudnessNormalization: false,
      loudnessMode: 'normal',
      autoplayEnabled: true,
      doubleClickAction: 'play',
      startupPlaybackContext: 'resume',
      pauseOnDeviceChange: false,
      speedFx: { speed: 1, pitchSemitones: 0, linkSpeedToPitch: false, keepAcrossTracks: true, reverbEnabled: false },
      defaultVolume: 80,
      smoothVolumeRamp: true,
      discordRpcEnabled: true,
      discordRpcActivityType: 'listening',
      discordRpcShowTimestamps: true,
      discordRpcHideWhenPaused: false,
      discordRpcShowSourceButton: false,
      updatedAt: now,
    };
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/sync/preferences`, { token: alice.idToken, body: prefs })).status,
      200,
    );
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/sync/preferences`, {
        token: alice.idToken,
        body: { ...prefs, musicDir: 'C:/Secret/Music' },
      })).status,
      403,
    );

    // Favorites
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/sync/favorites`, {
        token: alice.idToken,
        body: { items: {}, tombstones: {}, updatedAt: now },
      })).status,
      200,
    );

    // EQ & meta + reject searchHistory > 50
    const eqMeta = {
      customEqPresets: {},
      trackVolumes: {},
      searchHistory: [{ query: 'lofi', source: 'all', searchedAt: new Date(now).toISOString() }],
      dismissedTrackIds: {},
      tombstones: {},
      updatedAt: now,
    };
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/sync/eq_and_meta`, { token: alice.idToken, body: eqMeta })).status,
      200,
    );
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/sync/eq_and_meta`, {
        token: alice.idToken,
        body: {
          ...eqMeta,
          searchHistory: Array.from({ length: 51 }, (_, i) => ({ query: `q${i}` })),
        },
      })).status,
      403,
    );

    // Session
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/sync/session`, {
        token: alice.idToken,
        body: {
          currentTrack: null,
          positionMs: 0,
          upcoming: [],
          previous: [],
          loopMode: 'off',
          autoplay: true,
          volume: 80,
          updatedAt: now,
        },
      })).status,
      200,
    );

    // Playlist valid + reject name > 120 + immutable createdAt
    const playlist = {
      id: 'pl-1',
      name: 'Chill Mix',
      description: 'Evening favorites',
      coverUrl: null,
      sourceUrl: null,
      tracks: [],
      shardCount: 1,
      shardIndex: 0,
      parentId: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/playlists/pl-1`, { token: alice.idToken, body: playlist })).status,
      200,
    );
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/playlists/pl-1`, {
        token: alice.idToken,
        body: { ...playlist, name: 'x'.repeat(121) },
      })).status,
      403,
    );
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/playlists/pl-1`, {
        token: alice.idToken,
        body: { ...playlist, createdAt: now + 5 },
      })).status,
      403,
    );

    // History month valid + reject bad monthId
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/history_months/2026-12`, {
        token: alice.idToken,
        body: { month: '2026-12', sessions: {}, summary: { totalPlays: 0 }, updatedAt: now },
      })).status,
      200,
    );
    assert.equal(
      (await fsRequest('PATCH', `users/${alice.localId}/history_months/bad-month`, {
        token: alice.idToken,
        body: { month: '2026-12', sessions: {}, summary: {}, updatedAt: now },
      })).status,
      403,
    );

    // Delete allowed for owner, denied for others
    assert.equal((await fsRequest('DELETE', `users/${alice.localId}/playlists/pl-1`, { token: bob.idToken })).status, 403);
    assert.equal((await fsRequest('DELETE', `users/${alice.localId}/playlists/pl-1`, { token: alice.idToken })).status, 200);
  });
});
