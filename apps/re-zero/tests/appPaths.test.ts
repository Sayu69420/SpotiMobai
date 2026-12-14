import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveAppPaths } from '../electron/paths.js';

describe('resolveAppPaths (Installer vs Zero-Trace Portable Mode)', () => {
  it('routes all user data to defaultUserDataDir in Installer mode', () => {
    const defaultDir = path.resolve('C:\\Users\\Demo\\AppData\\Roaming\\Spotibai');
    const paths = resolveAppPaths({ portableDir: null, defaultUserDataDir: defaultDir });

    assert.equal(paths.isPortable, false);
    assert.equal(paths.dataDir, defaultDir);
    assert.equal(paths.prefsPath, path.join(defaultDir, 're-zero-prefs.json'));
    assert.equal(paths.dbPath, path.join(defaultDir, 'kaijin.db'));
    assert.equal(paths.mediaCacheDir, path.join(defaultDir, 'media-cache'));
    assert.equal(paths.backgroundsDir, path.join(defaultDir, 'backgrounds'));
  });

  it('routes all user data into <PORTABLE_EXECUTABLE_DIR>\\data in Portable mode', () => {
    const usbDir = path.resolve('E:\\SpotibaiPortable');
    const defaultDir = path.resolve('C:\\Users\\Demo\\AppData\\Roaming\\Spotibai');
    const paths = resolveAppPaths({ portableDir: usbDir, defaultUserDataDir: defaultDir });

    const expectedData = path.join(usbDir, 'data');
    assert.equal(paths.isPortable, true);
    assert.equal(paths.dataDir, expectedData);
    assert.equal(paths.sessionDataDir, path.join(expectedData, 'chromium'));
    assert.equal(paths.prefsPath, path.join(expectedData, 're-zero-prefs.json'));
    assert.equal(paths.dbPath, path.join(expectedData, 'kaijin.db'));
    assert.equal(paths.lavalinkSecretPath, path.join(expectedData, 'lavalink-secret.json'));
    assert.equal(paths.logPath, path.join(expectedData, 'spotibai-backend.log'));
    assert.ok(!paths.dataDir.startsWith(defaultDir), 'Must never touch APPDATA in portable mode');
  });
});
