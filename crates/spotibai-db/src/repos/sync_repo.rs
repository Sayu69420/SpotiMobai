use std::collections::{HashMap, HashSet};
use chrono::{Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use spotibai_core::{
    array_to_bands_vec, bands_vec_to_array, parse_canonical_track_id, CloudSyncOptions,
    EqualizerBand, FavoriteEntry, PlaybackSession, Playlist, PlaylistTrack, SearchHistoryItem,
    SearchSource, Track,
};
use crate::client::Database;
use crate::error::DbResult;
use crate::repos::favorites_repo::row_to_track;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDirtyNamespace {
    pub namespace: String,
    pub last_local_change_at: Option<String>,
    pub last_synced_at: Option<String>,
    pub remote_etag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTombstone {
    pub entity_type: String,
    pub entity_id: String,
    pub deleted_at: String,
    pub synced: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedHistorySession {
    pub play_session_id: String,
    pub track: Track,
    pub listened_ms: i64,
    pub counted_play: bool,
    pub played_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedEqPreset {
    pub name: String,
    pub bands: Vec<EqualizerBand>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedTrackVolume {
    pub track_identifier: String,
    pub volume: u32,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedEqAndMeta {
    pub custom_eq_presets: Vec<ExportedEqPreset>,
    pub track_volumes: Vec<ExportedTrackVolume>,
    pub search_history: Vec<SearchHistoryItem>,
    pub dismissed_track_ids: HashMap<String, String>,
}

pub fn is_profile_sync_enabled_conn(conn: &Connection, profile_id: &str) -> bool {
    conn.query_row(
        "SELECT sync_enabled FROM profiles WHERE id = ?",
        params![profile_id],
        |r| Ok(r.get::<_, i64>(0)? != 0),
    )
    .unwrap_or(false)
}

pub fn mark_dirty_conn(conn: &Connection, profile_id: &str, namespace: &str) -> DbResult<()> {
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO sync_state (profile_id, namespace, dirty, last_local_change_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(profile_id, namespace) DO UPDATE SET
           dirty = 1,
           last_local_change_at = excluded.last_local_change_at",
        params![profile_id, namespace, now],
    )?;
    Ok(())
}

pub fn mark_dirty_if_sync_enabled_conn(
    conn: &Connection,
    profile_id: &str,
    namespace: &str,
) -> DbResult<()> {
    if is_profile_sync_enabled_conn(conn, profile_id) {
        mark_dirty_conn(conn, profile_id, namespace)?;
    }
    Ok(())
}

pub fn record_tombstone_conn(
    conn: &Connection,
    profile_id: &str,
    entity_type: &str,
    entity_id: &str,
) -> DbResult<()> {
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO sync_tombstones (profile_id, entity_type, entity_id, deleted_at, synced)
         VALUES (?, ?, ?, ?, 0)
         ON CONFLICT(profile_id, entity_type, entity_id) DO UPDATE SET
           deleted_at = excluded.deleted_at,
           synced = 0",
        params![profile_id, entity_type, entity_id, now],
    )?;
    Ok(())
}

pub fn record_tombstone_if_sync_enabled_conn(
    conn: &Connection,
    profile_id: &str,
    entity_type: &str,
    entity_id: &str,
) -> DbResult<()> {
    if is_profile_sync_enabled_conn(conn, profile_id) {
        record_tombstone_conn(conn, profile_id, entity_type, entity_id)?;
    }
    Ok(())
}

pub fn clear_tombstone_conn(
    conn: &Connection,
    profile_id: &str,
    entity_type: &str,
    entity_id: &str,
) -> DbResult<()> {
    conn.execute(
        "DELETE FROM sync_tombstones WHERE profile_id = ? AND entity_type = ? AND entity_id = ?",
        params![profile_id, entity_type, entity_id],
    )?;
    Ok(())
}

#[derive(Clone)]
pub struct SyncRepo {
    db: Database,
}

impl SyncRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn is_sync_enabled(&self, profile_id: &str) -> bool {
        self.db
            .with_conn(|c| Ok(is_profile_sync_enabled_conn(c, profile_id)))
            .unwrap_or(false)
    }

    pub fn mark_dirty(&self, profile_id: &str, namespace: &str) -> DbResult<()> {
        self.db.with_conn(|c| mark_dirty_conn(c, profile_id, namespace))
    }

    pub fn mark_dirty_if_sync_enabled(&self, profile_id: &str, namespace: &str) -> DbResult<()> {
        self.db
            .with_conn(|c| mark_dirty_if_sync_enabled_conn(c, profile_id, namespace))
    }

    pub fn mark_all_namespaces_dirty(&self, profile_id: &str) -> DbResult<()> {
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            for ns in ["profile", "preferences", "favorites", "playlists", "eq_and_meta", "session"] {
                mark_dirty_conn(&tx, profile_id, ns)?;
            }
            let months: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT DISTINCT SUBSTR(played_at, 1, 7) FROM listening_history
                     WHERE profile_id = ? AND is_legacy = 0 AND play_session_id IS NOT NULL",
                )?;
                let rows = stmt.query_map(params![profile_id], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            for m in months {
                if m.len() == 7 {
                    mark_dirty_conn(&tx, profile_id, &format!("history:{m}"))?;
                }
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn record_tombstone(&self, profile_id: &str, entity_type: &str, entity_id: &str) -> DbResult<()> {
        self.db
            .with_conn(|c| record_tombstone_conn(c, profile_id, entity_type, entity_id))
    }

    pub fn list_dirty_namespaces(&self, profile_id: &str) -> DbResult<Vec<SyncDirtyNamespace>> {
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT namespace, last_local_change_at, last_synced_at, remote_etag
                 FROM sync_state WHERE profile_id = ? AND dirty = 1
                 ORDER BY namespace ASC",
            )?;
            let rows = stmt.query_map(params![profile_id], |r| {
                Ok(SyncDirtyNamespace {
                    namespace: r.get(0)?,
                    last_local_change_at: r.get(1)?,
                    last_synced_at: r.get(2)?,
                    remote_etag: r.get(3)?,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
        })
    }

    pub fn count_dirty(&self, profile_id: &str) -> DbResult<u64> {
        self.db.with_conn(|c| {
            let cnt: i64 = c.query_row(
                "SELECT COUNT(*) FROM sync_state WHERE profile_id = ? AND dirty = 1",
                params![profile_id],
                |r| r.get(0),
            )?;
            Ok(cnt.max(0) as u64)
        })
    }

    pub fn clear_dirty(
        &self,
        profile_id: &str,
        namespace: &str,
        synced_at: &str,
        remote_etag: Option<&str>,
    ) -> DbResult<()> {
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO sync_state (profile_id, namespace, dirty, last_synced_at, remote_etag)
                 VALUES (?, ?, 0, ?, ?)
                 ON CONFLICT(profile_id, namespace) DO UPDATE SET
                   dirty = 0,
                   last_synced_at = excluded.last_synced_at,
                   remote_etag = COALESCE(excluded.remote_etag, sync_state.remote_etag)",
                params![profile_id, namespace, synced_at, remote_etag],
            )?;
            Ok(())
        })
    }

    pub fn list_tombstones(&self, profile_id: &str, entity_type: &str) -> DbResult<Vec<SyncTombstone>> {
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT entity_type, entity_id, deleted_at, synced
                 FROM sync_tombstones WHERE profile_id = ? AND entity_type = ?",
            )?;
            let rows = stmt.query_map(params![profile_id, entity_type], |r| {
                Ok(SyncTombstone {
                    entity_type: r.get(0)?,
                    entity_id: r.get(1)?,
                    deleted_at: r.get(2)?,
                    synced: r.get::<_, i64>(3)? != 0,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
        })
    }

    pub fn mark_tombstones_synced(&self, profile_id: &str, entity_type: &str) -> DbResult<()> {
        self.db.with_conn(|c| {
            c.execute(
                "UPDATE sync_tombstones SET synced = 1 WHERE profile_id = ? AND entity_type = ?",
                params![profile_id, entity_type],
            )?;
            Ok(())
        })
    }

    pub fn prune_synced_tombstones(&self, older_than_days: i64) -> DbResult<u64> {
        let cutoff = (Utc::now() - Duration::days(older_than_days.max(1))).to_rfc3339();
        self.db.with_conn(|c| {
            let n = c.execute(
                "DELETE FROM sync_tombstones WHERE synced = 1 AND deleted_at < ?",
                params![cutoff],
            )?;
            Ok(n as u64)
        })
    }

    pub fn find_profile_by_firebase_uid(&self, uid: &str) -> DbResult<Option<String>> {
        self.db.with_conn(|c| {
            c.query_row(
                "SELECT id FROM profiles WHERE firebase_uid = ?",
                params![uid],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
        })
    }

    pub fn link_profile_cloud(
        &self,
        profile_id: &str,
        firebase_uid: &str,
        email: &str,
        email_verified: bool,
        sync_enabled: bool,
    ) -> DbResult<()> {
        self.db.with_conn(|c| {
            c.execute(
                "UPDATE profiles
                 SET firebase_uid = ?, account_email = ?, email_verified = ?, sync_enabled = ?
                 WHERE id = ?",
                params![
                    firebase_uid,
                    email,
                    if email_verified { 1i64 } else { 0i64 },
                    if sync_enabled { 1i64 } else { 0i64 },
                    profile_id
                ],
            )?;
            Ok(())
        })
    }

    pub fn unlink_profile_cloud(&self, profile_id: &str) -> DbResult<()> {
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            tx.execute(
                "UPDATE profiles
                 SET firebase_uid = NULL, account_email = NULL, email_verified = 0, sync_enabled = 0, last_synced_at = NULL
                 WHERE id = ?",
                params![profile_id],
            )?;
            tx.execute("DELETE FROM sync_state WHERE profile_id = ?", params![profile_id])?;
            tx.execute("DELETE FROM sync_tombstones WHERE profile_id = ?", params![profile_id])?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn update_profile_email_verified(&self, profile_id: &str, verified: bool) -> DbResult<()> {
        self.db.with_conn(|c| {
            c.execute(
                "UPDATE profiles SET email_verified = ? WHERE id = ?",
                params![if verified { 1i64 } else { 0i64 }, profile_id],
            )?;
            Ok(())
        })
    }

    pub fn update_profile_last_synced(&self, profile_id: &str, ts: &str) -> DbResult<()> {
        self.db.with_conn(|c| {
            c.execute(
                "UPDATE profiles SET last_synced_at = ? WHERE id = ?",
                params![ts, profile_id],
            )?;
            Ok(())
        })
    }

    pub fn get_sync_options(&self, profile_id: &str) -> DbResult<CloudSyncOptions> {
        self.db.with_conn(|c| {
            let raw: Option<String> = c
                .query_row(
                    "SELECT sync_options_json FROM profiles WHERE id = ?",
                    params![profile_id],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
            Ok(raw
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default())
        })
    }

    pub fn set_sync_options(&self, profile_id: &str, opts: &CloudSyncOptions) -> DbResult<()> {
        let json = serde_json::to_string(opts)?;
        self.db.with_conn(|c| {
            c.execute(
                "UPDATE profiles SET sync_options_json = ? WHERE id = ?",
                params![json, profile_id],
            )?;
            Ok(())
        })
    }

    // ---------- Non-dirtying Export / Apply helpers for Cloud Sync ----------

    pub fn export_favorites(&self, profile_id: &str) -> DbResult<Vec<FavoriteEntry>> {
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, favorited_at
                 FROM favorites WHERE profile_id = ? AND source != 'local'
                 ORDER BY favorited_at DESC",
            )?;
            let rows = stmt.query_map(params![profile_id], |r| {
                let track = row_to_track(
                    r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?,
                    r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?,
                );
                Ok(FavoriteEntry { track, favorited_at: r.get(9)? })
            })?;
            rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
        })
    }

    pub fn apply_remote_favorites(
        &self,
        profile_id: &str,
        upserts: &[FavoriteEntry],
        delete_ids: &[String],
    ) -> DbResult<()> {
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            for id in delete_ids {
                tx.execute(
                    "DELETE FROM favorites WHERE profile_id = ? AND track_identifier = ?",
                    params![profile_id, id],
                )?;
            }
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO favorites (profile_id, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, favorited_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
                     ON CONFLICT(profile_id, track_identifier) DO UPDATE SET
                       title = excluded.title,
                       author = excluded.author,
                       duration_ms = excluded.duration_ms,
                       uri = excluded.uri,
                       artwork_url = excluded.artwork_url,
                       source = excluded.source,
                       favorited_at = excluded.favorited_at",
                )?;
                for fav in upserts {
                    if fav.track.source == SearchSource::Local {
                        continue;
                    }
                    let canonical = parse_canonical_track_id(&fav.track.identifier).canonical_id;
                    stmt.execute(params![
                        profile_id,
                        canonical,
                        fav.track.encoded,
                        fav.track.title,
                        fav.track.author,
                        fav.track.duration_ms.round().max(0.0) as i64,
                        fav.track.uri,
                        fav.track.artwork_url,
                        fav.track.source.as_str(),
                        fav.favorited_at
                    ])?;
                }
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn export_playlists(&self, profile_id: &str) -> DbResult<Vec<Playlist>> {
        self.db.with_conn(|c| {
            let mut pl_stmt = c.prepare_cached(
                "SELECT id, name, description, cover_url, source_url, created_at, updated_at
                 FROM playlists WHERE profile_id = ? ORDER BY updated_at DESC",
            )?;
            let meta_rows: Vec<(String, String, Option<String>, Option<String>, Option<String>, String, String)> = pl_stmt
                .query_map(params![profile_id], |r| {
                    Ok((
                        r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?,
                        r.get(4)?, r.get(5)?, r.get(6)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;

            let mut tr_stmt = c.prepare_cached(
                "SELECT id, position, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, added_at
                 FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC",
            )?;

            let mut out = Vec::with_capacity(meta_rows.len());
            for (id, name, description, cover_url, source_url, created_at, updated_at) in meta_rows {
                let tracks: Vec<PlaylistTrack> = tr_stmt
                    .query_map(params![id], |r| {
                        let track = row_to_track(
                            r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?,
                            r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?,
                        );
                        Ok(PlaylistTrack {
                            track,
                            entry_id: r.get(0)?,
                            position: r.get::<_, i64>(1)?.max(0) as u32,
                            added_at: r.get(11)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                let total_duration_ms: f64 = tracks.iter().map(|t| t.track.duration_ms.max(0.0)).sum();
                out.push(Playlist {
                    id,
                    name,
                    description,
                    cover_url,
                    track_count: tracks.len() as u64,
                    total_duration_ms,
                    source_url,
                    created_at,
                    updated_at,
                    tracks,
                });
            }
            Ok(out)
        })
    }

    pub fn apply_remote_playlist(&self, profile_id: &str, pl: &Playlist) -> DbResult<()> {
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            // Preserve local-only tracks already present on this machine
            let local_only: Vec<PlaylistTrack> = {
                let mut stmt = tx.prepare_cached(
                    "SELECT id, position, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, added_at
                     FROM playlist_tracks WHERE playlist_id = ? AND source = 'local' ORDER BY position ASC",
                )?;
                let rows = stmt.query_map(params![pl.id], |r| {
                    let track = row_to_track(
                        r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?,
                        r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?,
                    );
                    Ok(PlaylistTrack {
                        track,
                        entry_id: r.get(0)?,
                        position: r.get::<_, i64>(1)?.max(0) as u32,
                        added_at: r.get(11)?,
                    })
                })?;
                rows.collect::<Result<Vec<_>, _>>()?
            };

            // Handle case-insensitive name collision cleanly
            let conflict: Option<String> = tx
                .query_row(
                    "SELECT id FROM playlists WHERE profile_id = ? AND name = ? COLLATE NOCASE AND id != ?",
                    params![profile_id, pl.name, pl.id],
                    |r| r.get(0),
                )
                .optional()?;
            let safe_name = if conflict.is_some() {
                format!("{} (Cloud)", pl.name.chars().take(110).collect::<String>())
            } else {
                pl.name.clone()
            };

            tx.execute(
                "INSERT INTO playlists (id, profile_id, name, description, cover_url, source_url, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   description = excluded.description,
                   cover_url = excluded.cover_url,
                   source_url = excluded.source_url,
                   updated_at = excluded.updated_at",
                params![
                    pl.id,
                    profile_id,
                    safe_name,
                    pl.description,
                    pl.cover_url,
                    pl.source_url,
                    pl.created_at,
                    pl.updated_at
                ],
            )?;
            tx.execute("DELETE FROM playlist_tracks WHERE playlist_id = ?", params![pl.id])?;

            let mut ins = tx.prepare_cached(
                "INSERT INTO playlist_tracks (id, playlist_id, position, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, added_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )?;
            let mut pos = 0i64;
            for pt in &pl.tracks {
                if pt.track.source == SearchSource::Local {
                    continue;
                }
                let canonical = parse_canonical_track_id(&pt.track.identifier).canonical_id;
                ins.execute(params![
                    pt.entry_id,
                    pl.id,
                    pos,
                    canonical,
                    pt.track.encoded,
                    pt.track.title,
                    pt.track.author,
                    pt.track.duration_ms.round().max(0.0) as i64,
                    pt.track.uri,
                    pt.track.artwork_url,
                    pt.track.source.as_str(),
                    Option::<String>::None,
                    pt.added_at
                ])?;
                pos += 1;
            }
            for pt in local_only {
                ins.execute(params![
                    pt.entry_id,
                    pl.id,
                    pos,
                    pt.track.identifier,
                    pt.track.encoded,
                    pt.track.title,
                    pt.track.author,
                    pt.track.duration_ms.round().max(0.0) as i64,
                    pt.track.uri,
                    pt.track.artwork_url,
                    pt.track.source.as_str(),
                    pt.track.local_path,
                    pt.added_at
                ])?;
                pos += 1;
            }
            drop(ins);
            tx.commit()?;
            Ok(())
        })
    }

    pub fn delete_remote_playlist(&self, profile_id: &str, playlist_id: &str) -> DbResult<()> {
        self.db.with_conn(|c| {
            c.execute(
                "DELETE FROM playlists WHERE profile_id = ? AND id = ?",
                params![profile_id, playlist_id],
            )?;
            Ok(())
        })
    }

    pub fn list_history_months(&self, profile_id: &str) -> DbResult<Vec<String>> {
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT DISTINCT SUBSTR(played_at, 1, 7) FROM listening_history
                 WHERE profile_id = ? AND is_legacy = 0 AND play_session_id IS NOT NULL
                 ORDER BY 1 DESC",
            )?;
            let rows = stmt.query_map(params![profile_id], |r| r.get::<_, String>(0))?;
            let mut out = Vec::new();
            for r in rows {
                let m = r?;
                if m.len() == 7 {
                    out.push(m);
                }
            }
            Ok(out)
        })
    }

    pub fn export_history_month(
        &self,
        profile_id: &str,
        month: &str,
    ) -> DbResult<Vec<ExportedHistorySession>> {
        let like_pattern = format!("{month}%");
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT play_session_id, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, listened_ms, counted_play, played_at
                 FROM listening_history
                 WHERE profile_id = ? AND is_legacy = 0 AND play_session_id IS NOT NULL AND source != 'local' AND played_at LIKE ?
                 ORDER BY played_at ASC",
            )?;
            let rows = stmt.query_map(params![profile_id, like_pattern], |r| {
                let track = row_to_track(
                    r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?,
                    r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?,
                );
                Ok(ExportedHistorySession {
                    play_session_id: r.get(0)?,
                    track,
                    listened_ms: r.get::<_, i64>(10)?.max(0),
                    counted_play: r.get::<_, i64>(11)? != 0,
                    played_at: r.get(12)?,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
        })
    }

    pub fn apply_remote_history_sessions(
        &self,
        profile_id: &str,
        sessions: &[ExportedHistorySession],
    ) -> DbResult<()> {
        if sessions.is_empty() {
            return Ok(());
        }
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO listening_history (profile_id, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, requester_origin, listened_ms, counted_play, play_session_id, is_legacy, played_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'cloud-sync', ?, ?, ?, 0, ?)
                     ON CONFLICT(profile_id, play_session_id) WHERE play_session_id IS NOT NULL DO UPDATE SET
                       listened_ms = MAX(listening_history.listened_ms, excluded.listened_ms),
                       counted_play = MAX(listening_history.counted_play, excluded.counted_play),
                       duration_ms = MAX(listening_history.duration_ms, excluded.duration_ms)",
                )?;
                for s in sessions {
                    if s.track.source == SearchSource::Local {
                        continue;
                    }
                    let canonical = parse_canonical_track_id(&s.track.identifier).canonical_id;
                    stmt.execute(params![
                        profile_id,
                        canonical,
                        s.track.encoded,
                        s.track.title,
                        s.track.author,
                        s.track.duration_ms.round().max(0.0) as i64,
                        s.track.uri,
                        s.track.artwork_url,
                        s.track.source.as_str(),
                        s.listened_ms.max(0),
                        if s.counted_play { 1i64 } else { 0i64 },
                        s.play_session_id,
                        s.played_at
                    ])?;
                }
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn export_eq_and_meta(&self, profile_id: &str) -> DbResult<ExportedEqAndMeta> {
        self.db.with_conn(|c| {
            let custom_eq_presets: Vec<ExportedEqPreset> = {
                let mut stmt = c.prepare_cached(
                    "SELECT name, bands_json, updated_at FROM eq_presets
                     WHERE profile_id = ? AND is_builtin = 0",
                )?;
                let rows = stmt.query_map(params![profile_id], |r| {
                    let name: String = r.get(0)?;
                    let json: String = r.get(1)?;
                    let updated_at: String = r.get(2)?;
                    let parsed: Vec<EqualizerBand> = serde_json::from_str(&json).unwrap_or_default();
                    Ok(ExportedEqPreset {
                        name,
                        bands: array_to_bands_vec(&bands_vec_to_array(&parsed)),
                        updated_at,
                    })
                })?;
                rows.collect::<Result<Vec<_>, _>>()?
            };

            let track_volumes: Vec<ExportedTrackVolume> = {
                let mut stmt = c.prepare_cached(
                    "SELECT track_identifier, volume, updated_at FROM track_volumes WHERE profile_id = ?",
                )?;
                let rows = stmt.query_map(params![profile_id], |r| {
                    Ok(ExportedTrackVolume {
                        track_identifier: r.get(0)?,
                        volume: r.get::<_, i64>(1)?.clamp(0, 150) as u32,
                        updated_at: r.get(2)?,
                    })
                })?;
                rows.collect::<Result<Vec<_>, _>>()?
            };

            let search_history: Vec<SearchHistoryItem> = {
                let mut stmt = c.prepare_cached(
                    "SELECT id, query, source, searched_at FROM search_history
                     WHERE profile_id = ? ORDER BY searched_at DESC, id DESC LIMIT 50",
                )?;
                let rows = stmt.query_map(params![profile_id], |r| {
                    Ok(SearchHistoryItem {
                        id: r.get(0)?,
                        query: r.get(1)?,
                        source: r.get(2)?,
                        searched_at: r.get(3)?,
                    })
                })?;
                rows.collect::<Result<Vec<_>, _>>()?
            };

            let mut dismissed_track_ids = HashMap::new();
            {
                let mut stmt = c.prepare_cached(
                    "SELECT track_identifier, dismissed_at FROM dismissed_tracks WHERE profile_id = ?",
                )?;
                let rows = stmt.query_map(params![profile_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
                for r in rows {
                    let (k, v) = r?;
                    dismissed_track_ids.insert(k, v);
                }
            }

            Ok(ExportedEqAndMeta {
                custom_eq_presets,
                track_volumes,
                search_history,
                dismissed_track_ids,
            })
        })
    }

    pub fn apply_remote_eq_and_meta(
        &self,
        profile_id: &str,
        data: &ExportedEqAndMeta,
        deleted_eq_names: &[String],
        deleted_volume_ids: &[String],
    ) -> DbResult<()> {
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            for name in deleted_eq_names {
                tx.execute(
                    "DELETE FROM eq_presets WHERE profile_id = ? AND LOWER(name) = LOWER(?) AND is_builtin = 0",
                    params![profile_id, name],
                )?;
            }
            for p in &data.custom_eq_presets {
                let lower = p.name.trim().to_ascii_lowercase();
                let id = format!("{profile_id}:{lower}");
                let json = serde_json::to_string(&p.bands)?;
                tx.execute(
                    "INSERT INTO eq_presets (id, profile_id, name, bands_json, is_builtin, updated_at)
                     VALUES (?, ?, ?, ?, 0, ?)
                     ON CONFLICT(id) DO UPDATE SET name = excluded.name, bands_json = excluded.bands_json, updated_at = excluded.updated_at",
                    params![id, profile_id, p.name.trim(), json, p.updated_at],
                )?;
            }
            for id in deleted_volume_ids {
                tx.execute(
                    "DELETE FROM track_volumes WHERE profile_id = ? AND track_identifier = ?",
                    params![profile_id, id],
                )?;
            }
            for tv in &data.track_volumes {
                tx.execute(
                    "INSERT INTO track_volumes (profile_id, track_identifier, volume, updated_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(profile_id, track_identifier) DO UPDATE SET volume = excluded.volume, updated_at = excluded.updated_at",
                    params![profile_id, tv.track_identifier, tv.volume.min(150) as i64, tv.updated_at],
                )?;
            }
            // Merge search history (keep newest 50 deduped case-insensitively)
            let mut seen = HashSet::new();
            tx.execute("DELETE FROM search_history WHERE profile_id = ?", params![profile_id])?;
            for item in &data.search_history {
                let key = item.query.trim().to_ascii_lowercase();
                if key.is_empty() || !seen.insert(key) {
                    continue;
                }
                if seen.len() > 50 {
                    break;
                }
                tx.execute(
                    "INSERT INTO search_history (profile_id, query, source, searched_at) VALUES (?, ?, ?, ?)",
                    params![profile_id, item.query.trim(), item.source, item.searched_at],
                )?;
            }
            for (tid, ts) in &data.dismissed_track_ids {
                tx.execute(
                    "INSERT OR REPLACE INTO dismissed_tracks (profile_id, track_identifier, dismissed_at) VALUES (?, ?, ?)",
                    params![profile_id, tid, ts],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn export_session(&self, profile_id: &str) -> DbResult<Option<PlaybackSession>> {
        self.db.with_conn(|c| {
            let raw: Option<String> = c
                .query_row(
                    "SELECT payload_json FROM session_state WHERE profile_id = ?",
                    params![profile_id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(json) = raw else { return Ok(None) };
            Ok(serde_json::from_str::<PlaybackSession>(&json).ok())
        })
    }

    pub fn apply_remote_session(&self, profile_id: &str, session: &PlaybackSession) -> DbResult<()> {
        let json = serde_json::to_string(session)?;
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO session_state (profile_id, payload_json, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(profile_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at",
                params![profile_id, json, now],
            )?;
            Ok(())
        })
    }
}
