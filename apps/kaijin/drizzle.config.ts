import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { defineConfig } from 'drizzle-kit';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

dotenv.config({ path: path.join(REPO_ROOT, '.env'), override: false });

const rawDbPath = process.env.DB_PATH?.trim() || './data/kaijin.db';
const resolvedDbPath = path.isAbsolute(rawDbPath) ? rawDbPath : path.resolve(REPO_ROOT, rawDbPath);

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'sqlite',
  dbCredentials: {
    url: resolvedDbPath,
  },
});
