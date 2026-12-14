import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { createLogger } from '../utils/logger.js';

const log = createLogger('db:migrations');

export interface MigrationDefinition {
  version: number;
  name: string;
  up(sqlite: Database.Database): void;
  down(sqlite: Database.Database): void;
}

export interface MigrationRunResult {
  appliedVersions: number[];
  currentVersion: number;
  backupPath: string | null;
}

function getColumnNames(sqlite: Database.Database, table: string): Set<string> {
  const rows = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function ensureMigrationsTable(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function createPreMigrationBackup(
  sqlite: Database.Database,
  dbPath: string,
  targetVersion: number,
): string | null {
  if (dbPath === ':memory:' || !fs.existsSync(dbPath)) {
    return null;
  }
  try {
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    log.warn('WAL checkpoint before backup failed (continuing with file copy)', err);
  }
  const backupDir = path.join(path.dirname(dbPath), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `kaijin-pre-v${targetVersion}-${stamp}.db`);
  fs.copyFileSync(dbPath, backupPath);
  log.info(`Created pre-migration database backup: ${backupPath}`);
  return backupPath;
}

export const MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: '001_accurate_listening_stats_and_features',
    up(sqlite) {
      const cols = getColumnNames(sqlite, 'listening_history');
      if (!cols.has('listened_ms')) {
        sqlite.exec(`ALTER TABLE listening_history ADD COLUMN listened_ms INTEGER NOT NULL DEFAULT 0;`);
      }
      if (!cols.has('counted_play')) {
        sqlite.exec(`ALTER TABLE listening_history ADD COLUMN counted_play INTEGER NOT NULL DEFAULT 0;`);
      }
      if (!cols.has('play_session_id')) {
        sqlite.exec(`ALTER TABLE listening_history ADD COLUMN play_session_id TEXT;`);
      }
      if (!cols.has('is_legacy')) {
        sqlite.exec(`ALTER TABLE listening_history ADD COLUMN is_legacy INTEGER NOT NULL DEFAULT 0;`);
      }

      sqlite.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_history_play_session
          ON listening_history (play_session_id)
          WHERE play_session_id IS NOT NULL;
      `);

      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS legacy_stats_backup (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          backed_up_at TEXT NOT NULL DEFAULT (datetime('now')),
          legacy_row_count INTEGER NOT NULL,
          legacy_total_duration_ms INTEGER NOT NULL,
          legacy_unique_tracks INTEGER NOT NULL
        );
      `);

      // Archive inflated pre-migration full-duration rows and reset their listened totals
      // while preserving rows so Jump back in / Daily Mix remain populated.
      const legacySummary = sqlite
        .prepare<[], { row_count: number; total_duration_ms: number; unique_tracks: number }>(`
          SELECT
            COUNT(*) AS row_count,
            COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
            COUNT(DISTINCT track_identifier) AS unique_tracks
          FROM listening_history
          WHERE play_session_id IS NULL AND is_legacy = 0
        `)
        .get();

      if (legacySummary && legacySummary.row_count > 0) {
        sqlite
          .prepare(
            `
            INSERT INTO legacy_stats_backup (
              backed_up_at,
              legacy_row_count,
              legacy_total_duration_ms,
              legacy_unique_tracks
            ) VALUES (?, ?, ?, ?)
          `,
          )
          .run(
            new Date().toISOString(),
            legacySummary.row_count,
            legacySummary.total_duration_ms,
            legacySummary.unique_tracks,
          );

        sqlite.exec(`
          UPDATE listening_history
          SET is_legacy = 1, listened_ms = 0, counted_play = 0
          WHERE play_session_id IS NULL AND is_legacy = 0;
        `);
      }

      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS dismissed_tracks (
          track_identifier TEXT PRIMARY KEY,
          dismissed_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS session_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          payload_json TEXT NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS artist_cache (
          artist_key TEXT PRIMARY KEY,
          payload_json TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
    },

    down(sqlite) {
      sqlite.exec(`DROP INDEX IF EXISTS idx_history_play_session;`);
      sqlite.exec(`DROP TABLE IF EXISTS artist_cache;`);
      sqlite.exec(`DROP TABLE IF EXISTS session_state;`);
      sqlite.exec(`DROP TABLE IF EXISTS dismissed_tracks;`);
      sqlite.exec(`DROP TABLE IF EXISTS legacy_stats_backup;`);

      const cols = getColumnNames(sqlite, 'listening_history');
      if (cols.has('is_legacy')) {
        sqlite.exec(`UPDATE listening_history SET is_legacy = 0 WHERE is_legacy = 1;`);
      }

      // Drop added columns cleanly (SQLite 3.35+ supports ALTER TABLE DROP COLUMN)
      for (const col of ['listened_ms', 'counted_play', 'play_session_id', 'is_legacy']) {
        if (cols.has(col)) {
          sqlite.exec(`ALTER TABLE listening_history DROP COLUMN ${col};`);
        }
      }
    },
  },
  {
    version: 2,
    name: '002_spotify_mirror_cache',
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS spotify_mirror_cache (
          spotify_id TEXT PRIMARY KEY,
          isrc TEXT,
          yt_video_id TEXT NOT NULL,
          confidence_score REAL NOT NULL DEFAULT 0,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_spotify_mirror_isrc
          ON spotify_mirror_cache (isrc)
          WHERE isrc IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_spotify_mirror_expires
          ON spotify_mirror_cache (expires_at ASC);
      `);
    },
    down(sqlite) {
      sqlite.exec(`DROP INDEX IF EXISTS idx_spotify_mirror_expires;`);
      sqlite.exec(`DROP INDEX IF EXISTS idx_spotify_mirror_isrc;`);
      sqlite.exec(`DROP TABLE IF EXISTS spotify_mirror_cache;`);
    },
  },
];

export function getAppliedMigrationVersions(sqlite: Database.Database): Set<number> {
  ensureMigrationsTable(sqlite);
  const rows = sqlite
    .prepare<[], { version: number }>('SELECT version FROM schema_migrations ORDER BY version ASC')
    .all();
  return new Set(rows.map((r) => r.version));
}

export function runMigrations(
  sqlite: Database.Database,
  dbPath: string,
): MigrationRunResult {
  ensureMigrationsTable(sqlite);
  const applied = getAppliedMigrationVersions(sqlite);
  const pending = MIGRATIONS.filter((m) => !applied.has(m.version));

  if (pending.length === 0) {
    const currentVersion = applied.size > 0 ? Math.max(...applied) : 0;
    return { appliedVersions: [], currentVersion, backupPath: null };
  }

  const targetVersion = pending[pending.length - 1].version;
  const backupPath = createPreMigrationBackup(sqlite, dbPath, targetVersion);
  const appliedVersions: number[] = [];

  for (const migration of pending) {
    const runOne = sqlite.transaction(() => {
      migration.up(sqlite);
      sqlite
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString());
    });
    runOne();
    appliedVersions.push(migration.version);
    log.info(`Applied migration v${migration.version}: ${migration.name}`);
  }

  return {
    appliedVersions,
    currentVersion: targetVersion,
    backupPath,
  };
}

export function rollbackMigration(
  sqlite: Database.Database,
  targetVersion: number,
): number[] {
  ensureMigrationsTable(sqlite);
  const applied = getAppliedMigrationVersions(sqlite);
  const toRollback = [...MIGRATIONS]
    .filter((m) => applied.has(m.version) && m.version > targetVersion)
    .sort((a, b) => b.version - a.version);

  const rolledBack: number[] = [];
  for (const migration of toRollback) {
    const undoOne = sqlite.transaction(() => {
      migration.down(sqlite);
      sqlite.prepare('DELETE FROM schema_migrations WHERE version = ?').run(migration.version);
    });
    undoOne();
    rolledBack.push(migration.version);
    log.info(`Rolled back migration v${migration.version}: ${migration.name}`);
  }

  return rolledBack;
}
