import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import type { Track } from '@kaijin-re-zero/shared';
import { createDbClient } from '../src/db/client.js';
import {
  getAppliedMigrationVersions,
  rollbackMigration,
  runMigrations,
} from '../src/db/migrations.js';
import { HistoryRepository } from '../src/db/repositories/historyRepo.js';

const TRACK_A: Track = {
  encoded: 'enc-a',
  identifier: 'track-a',
  title: 'Song A',
  author: 'Artist A',
  durationMs: 240_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://example.com/a',
  artworkUrl: null,
  source: 'youtube',
  localPath: null,
};

describe('SQLite Migrations & Accurate Listening Stats', () => {
  it('backs up existing v0 DB, archives inflated legacy totals, migrates cleanly, and tracks accurate stats', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaijin-mig-test-'));
    const dbPath = path.join(tmpDir, 'kaijin.db');

    try {
      // 1. Seed a legacy v0 database (without listened_ms / counted_play / play_session_id)
      const rawSqlite = new Database(dbPath);
      const schemaSql = fs.readFileSync(
        path.resolve(process.cwd(), 'apps/kaijin/src/db/schema.sql'),
        'utf8',
      );
      rawSqlite.exec(schemaSql);
      rawSqlite
        .prepare(
          `INSERT INTO listening_history
            (track_identifier, track_encoded, title, author, duration_ms, source)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('legacy-1', 'enc-l1', 'Legacy Track 1', 'Legacy Artist', 210_000, 'youtube');
      rawSqlite
        .prepare(
          `INSERT INTO listening_history
            (track_identifier, track_encoded, title, author, duration_ms, source)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('legacy-2', 'enc-l2', 'Legacy Track 2', 'Legacy Artist', 190_000, 'youtube');
      rawSqlite.close();

      // 2. Open via createDbClient -> runs pre-migration backup + Migration v1
      const client = createDbClient(dbPath);
      const backupDir = path.join(tmpDir, 'backups');
      assert.equal(fs.existsSync(backupDir), true, 'Expected backups/ directory to be created');
      const backupFiles = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db'));
      assert.equal(backupFiles.length, 1, 'Expected exactly 1 pre-migration backup file');

      // 3. Verify legacy totals were archived into legacy_stats_backup
      const archived = client.sqlite
        .prepare<
          [],
          { legacy_row_count: number; legacy_total_duration_ms: number; legacy_unique_tracks: number }
        >('SELECT legacy_row_count, legacy_total_duration_ms, legacy_unique_tracks FROM legacy_stats_backup')
        .get();
      assert.deepEqual(archived, {
        legacy_row_count: 2,
        legacy_total_duration_ms: 400_000,
        legacy_unique_tracks: 2,
      });

      // 4. Verify inflated stats were reset to 0 while listRecent() still preserves legacy rows
      const historyRepo = new HistoryRepository(client);
      const initialStats = historyRepo.getStats();
      assert.equal(initialStats.totalPlays, 0);
      assert.equal(initialStats.totalDurationMs, 0);
      assert.equal(initialStats.uniqueTracks, 0);
      assert.equal(historyRepo.listRecent({ limit: 10 }).length, 2);

      // 5. Commit 1:23 (83,000 ms) of a 4:00 track -> 0 plays, 83,000 ms listened
      historyRepo.commitListeningSession({
        playSessionId: 'ps-test-1',
        track: TRACK_A,
        deltaListenedMs: 83_000,
        totalListenedMs: 83_000,
        countedPlay: false,
      });
      const midStats = historyRepo.getStats();
      assert.equal(midStats.totalDurationMs, 83_000);
      assert.equal(midStats.totalPlays, 0);
      assert.equal(midStats.uniqueTracks, 0);

      // 6. Idempotent follow-up flush for same playSessionId crossing 50% (125,000 ms)
      historyRepo.commitListeningSession({
        playSessionId: 'ps-test-1',
        track: TRACK_A,
        deltaListenedMs: 42_000,
        totalListenedMs: 125_000,
        countedPlay: true,
      });
      const finalStats = historyRepo.getStats();
      assert.equal(finalStats.totalDurationMs, 125_000);
      assert.equal(finalStats.totalPlays, 1);
      assert.equal(finalStats.uniqueTracks, 1);

      // 7. Test rollback (down) and re-apply (up)
      const rolledBack = rollbackMigration(client.sqlite, 0);
      assert.deepEqual(rolledBack, [1]);
      assert.equal(getAppliedMigrationVersions(client.sqlite).size, 0);

      const reapplied = runMigrations(client.sqlite, dbPath);
      assert.deepEqual(reapplied.appliedVersions, [1]);
      assert.equal(getAppliedMigrationVersions(client.sqlite).has(1), true);

      client.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
