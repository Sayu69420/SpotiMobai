import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { createLogger } from '../utils/logger.js';
import { runMigrations } from './migrations.js';
import { schema } from './schema.js';

const log = createLogger('db');

export type DrizzleDb = BetterSQLite3Database<typeof schema>;

export interface DbClient {
  readonly db: DrizzleDb;
  readonly sqlite: Database.Database;
  readonly dbPath: string;
  close(): void;
}

function loadSchemaSql(): string {
  const candidates: string[] = [];
  if (typeof __dirname !== 'undefined') {
    candidates.push(path.join(__dirname, 'schema.sql'));
    candidates.push(path.join(__dirname, 'db', 'schema.sql'));
  }
  try {
    if (import.meta?.url) {
      const schemaUrl = new URL('./schema.sql', import.meta.url);
      candidates.push(fileURLToPath(schemaUrl));
    }
  } catch {
    // Fallback handled by __dirname candidates in CJS bundles
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, 'utf8');
    }
  }
  throw new Error(`SQLite schema.sql not found (checked: ${candidates.join(', ')})`);
}

export function createDbClient(dbPath: string): DbClient {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('busy_timeout = 5000');

  const ddl = loadSchemaSql();
  sqlite.exec(ddl);
  runMigrations(sqlite, dbPath);

  const db = drizzle(sqlite, { schema });
  log.info(`SQLite initialized (${dbPath})`);

  let closed = false;
  return {
    db,
    sqlite,
    dbPath,
    close() {
      if (closed) return;
      closed = true;
      try {
        sqlite.close();
        log.info('SQLite connection closed');
      } catch (err) {
        log.error('Error closing SQLite', err);
      }
    },
  };
}
