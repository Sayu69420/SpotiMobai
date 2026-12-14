-- Kaijin SQLite Schema (7 tables + indexes)
-- Pragmas (WAL & foreign_keys=ON) are enabled at connection time in db/client.ts.

CREATE TABLE IF NOT EXISTS listening_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT,
  track_identifier TEXT NOT NULL,
  track_encoded TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  uri TEXT,
  artwork_url TEXT,
  source TEXT NOT NULL,
  local_path TEXT,
  requester_id TEXT,
  requester_name TEXT,
  requester_origin TEXT NOT NULL DEFAULT 'app',
  played_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_history_played_at
  ON listening_history (played_at DESC);

CREATE INDEX IF NOT EXISTS idx_history_identifier_played_at
  ON listening_history (track_identifier, played_at DESC);

CREATE INDEX IF NOT EXISTS idx_history_author
  ON listening_history (author);

CREATE TABLE IF NOT EXISTS favorites (
  track_identifier TEXT PRIMARY KEY,
  track_encoded TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  uri TEXT,
  artwork_url TEXT,
  source TEXT NOT NULL,
  local_path TEXT,
  favorited_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_favorites_favorited_at
  ON favorites (favorited_at DESC);

CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT,
  cover_url TEXT,
  source_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  id TEXT PRIMARY KEY,
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  track_identifier TEXT NOT NULL,
  track_encoded TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  uri TEXT,
  artwork_url TEXT,
  source TEXT NOT NULL,
  local_path TEXT,
  added_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_playlist_tracks_order
  ON playlist_tracks (playlist_id, position ASC);

CREATE TABLE IF NOT EXISTS eq_presets (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  bands_json TEXT NOT NULL,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id TEXT PRIMARY KEY,
  volume INTEGER NOT NULL DEFAULT 80,
  loop_mode TEXT NOT NULL DEFAULT 'off',
  autoplay INTEGER NOT NULL DEFAULT 1,
  stay_247 INTEGER NOT NULL DEFAULT 0,
  eq_preset TEXT NOT NULL DEFAULT 'flat',
  eq_bands_json TEXT,
  active_filters_json TEXT NOT NULL DEFAULT '[]',
  last_voice_channel_id TEXT,
  last_text_channel_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS queue_snapshots (
  guild_id TEXT PRIMARY KEY,
  voice_channel_id TEXT,
  text_channel_id TEXT,
  current_track_json TEXT,
  upcoming_json TEXT NOT NULL DEFAULT '[]',
  previous_json TEXT NOT NULL DEFAULT '[]',
  position_ms INTEGER NOT NULL DEFAULT 0,
  loop_mode TEXT NOT NULL DEFAULT 'off',
  volume INTEGER NOT NULL DEFAULT 80,
  filters_json TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS track_volumes (
  track_identifier TEXT PRIMARY KEY,
  volume INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS daily_mix_cache (
  date_key TEXT PRIMARY KEY,
  subtitle TEXT NOT NULL,
  seed_artists_json TEXT NOT NULL DEFAULT '[]',
  tracks_json TEXT NOT NULL DEFAULT '[]',
  generated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS local_cache (
  cache_key TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_cache_ns_access
  ON local_cache (namespace, last_accessed_at ASC);

CREATE INDEX IF NOT EXISTS idx_local_cache_expires
  ON local_cache (expires_at ASC);
