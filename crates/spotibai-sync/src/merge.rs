use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use fast_image_resize::{images::Image as FirImage, FilterType as FirFilter, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::{DynamicImage, ImageFormat, RgbaImage};
use serde_json::{Map, Value};
use spotibai_core::{
    parse_canonical_track_id, DesktopPreferences, FavoriteEntry, LoopMode, PlaybackSession,
    Playlist, PlaylistTrack, ProfilePreferences, SearchHistoryItem, SearchSource, Track,
};
use spotibai_db::{ExportedEqAndMeta, ExportedEqPreset, ExportedHistorySession, ExportedTrackVolume, SyncTombstone};

pub const PLAYLIST_SHARD_SIZE: usize = 1500;
const MAX_AVATAR_THUMB_BYTES: usize = 64 * 1024;

pub fn iso_to_epoch_ms(raw: &str) -> i64 {
    DateTime::parse_from_rfc3339(raw)
        .map(|d| d.timestamp_millis())
        .or_else(|_| {
            chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S")
                .map(|n| n.and_utc().timestamp_millis())
        })
        .unwrap_or(0)
}

pub fn epoch_ms_to_iso(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms.max(0))
        .unwrap_or_else(Utc::now)
        .to_rfc3339()
}

/// Resizes an avatar image to `128x128` WebP base64 strictly `<= 64 KB` raw bytes.
pub fn encode_avatar_thumb_base64(raw: &[u8]) -> Option<String> {
    let img = image::load_from_memory(raw).ok()?;
    let side = img.width().min(img.height());
    let cropped = img.crop_imm((img.width() - side) / 2, (img.height() - side) / 2, side, side);
    let rgba = cropped.to_rgba8();
    let src = FirImage::from_vec_u8(rgba.width(), rgba.height(), rgba.into_raw(), PixelType::U8x4).ok()?;
    let mut dst = FirImage::new(128, 128, PixelType::U8x4);
    let mut resizer = Resizer::new();
    let opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FirFilter::Lanczos3));
    resizer.resize(&src, &mut dst, &opts).ok()?;
    let out_img = RgbaImage::from_raw(128, 128, dst.into_vec())?;
    let mut buf = Vec::new();
    DynamicImage::ImageRgba8(out_img)
        .write_to(&mut Cursor::new(&mut buf), ImageFormat::WebP)
        .ok()?;
    if buf.len() > MAX_AVATAR_THUMB_BYTES {
        return None;
    }
    Some(B64.encode(&buf))
}

/// Strips local-only fields before writing a Track to Firestore.
pub fn sanitize_track_for_cloud(t: &Track) -> Option<Value> {
    if t.source == SearchSource::Local {
        return None;
    }
    let mut clean = t.clone();
    clean.local_path = None;
    clean.queue_item_id = None;
    serde_json::to_value(&clean).ok()
}

/// Builds the strictly allowlisted Firestore `sync/preferences` document (25 keys, NO machine-local fields).
pub fn build_synced_preferences_doc(
    prefs: &DesktopPreferences,
    profile_prefs: &ProfilePreferences,
    updated_at_ms: i64,
) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("theme".into(), Value::String(prefs.theme.as_str().to_string()));
    m.insert("windowOpacity".into(), Value::from(prefs.window_opacity as i64));
    m.insert("blurIntensity".into(), Value::from(prefs.blur_intensity as i64));
    m.insert("dynamicTintEnabled".into(), Value::Bool(prefs.dynamic_tint_enabled));
    m.insert("dynamicTintIntensity".into(), Value::from(prefs.dynamic_tint_intensity as i64));
    m.insert("texturePreset".into(), Value::String(prefs.texture_preset.as_str().to_string()));
    m.insert("textureIntensity".into(), Value::from(prefs.texture_intensity as i64));
    m.insert(
        "bgDisplayDefaults".into(),
        serde_json::json!({
            "positionX": prefs.custom_background.position_x,
            "positionY": prefs.custom_background.position_y,
            "zoom": prefs.custom_background.zoom,
            "blurPx": prefs.custom_background.blur_px,
            "dimPercent": prefs.custom_background.dim_percent,
            "autoColorSync": prefs.custom_background.auto_color_sync,
            "pauseWhenUnfocused": prefs.custom_background.pause_when_unfocused,
        }),
    );
    m.insert("crossfadeEnabled".into(), Value::Bool(prefs.crossfade_enabled));
    m.insert("crossfadeDurationSec".into(), Value::from(prefs.crossfade_duration_sec as i64));
    m.insert("loudnessNormalization".into(), Value::Bool(prefs.loudness_normalization));
    m.insert(
        "loudnessMode".into(),
        serde_json::to_value(prefs.loudness_mode).unwrap_or_else(|_| Value::String("normal".into())),
    );
    m.insert("autoplayEnabled".into(), Value::Bool(prefs.autoplay_enabled));
    m.insert(
        "doubleClickAction".into(),
        serde_json::to_value(prefs.double_click_action).unwrap_or_else(|_| Value::String("play".into())),
    );
    m.insert(
        "startupPlaybackContext".into(),
        serde_json::to_value(prefs.startup_playback_context).unwrap_or_else(|_| Value::String("resume".into())),
    );
    m.insert("pauseOnDeviceChange".into(), Value::Bool(prefs.pause_on_device_change));
    m.insert(
        "speedFx".into(),
        serde_json::to_value(&prefs.speed_fx).unwrap_or_else(|_| serde_json::json!({})),
    );
    m.insert("defaultVolume".into(), Value::from(profile_prefs.default_volume.min(150) as i64));
    m.insert("smoothVolumeRamp".into(), Value::Bool(profile_prefs.smooth_volume_ramp));
    m.insert("discordRpcEnabled".into(), Value::Bool(prefs.discord_rpc_enabled));
    m.insert(
        "discordRpcActivityType".into(),
        serde_json::to_value(prefs.discord_rpc_activity_type)
            .unwrap_or_else(|_| Value::String("listening".into())),
    );
    m.insert("discordRpcShowTimestamps".into(), Value::Bool(prefs.discord_rpc_show_timestamps));
    m.insert("discordRpcHideWhenPaused".into(), Value::Bool(prefs.discord_rpc_hide_when_paused));
    m.insert("discordRpcShowSourceButton".into(), Value::Bool(prefs.discord_rpc_show_source_button));
    m.insert("updatedAt".into(), Value::from(updated_at_ms));
    m
}

/// Applies synced cloud preferences onto local `ProfilePreferences`, strictly preserving
/// all local custom background media file paths, mediaKind, poster, and playbackRate.
pub fn apply_synced_preferences_to_profile(
    local: &mut ProfilePreferences,
    remote: &Map<String, Value>,
) {
    if let Some(t) = remote.get("theme").and_then(|v| serde_json::from_value(v.clone()).ok()) {
        local.theme = t;
    }
    if let Some(v) = remote.get("windowOpacity").and_then(Value::as_i64) {
        local.window_opacity = v.clamp(55, 100) as u32;
    }
    if let Some(v) = remote.get("blurIntensity").and_then(Value::as_i64) {
        local.blur_intensity = v.clamp(8, 32) as u32;
    }
    if let Some(v) = remote.get("dynamicTintEnabled").and_then(Value::as_bool) {
        local.dynamic_tint_enabled = v;
    }
    if let Some(v) = remote.get("dynamicTintIntensity").and_then(Value::as_i64) {
        local.dynamic_tint_intensity = v.clamp(0, 100) as u32;
    }
    if let Some(p) = remote.get("texturePreset").and_then(|v| serde_json::from_value(v.clone()).ok()) {
        local.texture_preset = p;
    }
    if let Some(v) = remote.get("textureIntensity").and_then(Value::as_i64) {
        local.texture_intensity = v.clamp(0, 100) as u32;
    }
    if let Some(bg) = remote.get("bgDisplayDefaults").and_then(Value::as_object) {
        if let Some(x) = bg.get("positionX").and_then(Value::as_f64) {
            local.custom_background.position_x = x.clamp(0.0, 100.0);
        }
        if let Some(y) = bg.get("positionY").and_then(Value::as_f64) {
            local.custom_background.position_y = y.clamp(0.0, 100.0);
        }
        if let Some(z) = bg.get("zoom").and_then(Value::as_f64) {
            local.custom_background.zoom = z.clamp(100.0, 200.0);
        }
        if let Some(b) = bg.get("blurPx").and_then(Value::as_f64) {
            local.custom_background.blur_px = b.clamp(0.0, 32.0);
        }
        if let Some(d) = bg.get("dimPercent").and_then(Value::as_f64) {
            local.custom_background.dim_percent = d.clamp(0.0, 85.0);
        }
        if let Some(a) = bg.get("autoColorSync").and_then(Value::as_bool) {
            local.custom_background.auto_color_sync = a;
        }
        if let Some(p) = bg.get("pauseWhenUnfocused").and_then(Value::as_bool) {
            local.custom_background.pause_when_unfocused = p;
        }
    }
    if let Some(v) = remote.get("crossfadeEnabled").and_then(Value::as_bool) {
        local.crossfade_enabled = v;
    }
    if let Some(v) = remote.get("crossfadeDurationSec").and_then(Value::as_i64) {
        local.crossfade_duration_sec = v.clamp(0, 12) as u32;
    }
    if let Some(v) = remote.get("loudnessNormalization").and_then(Value::as_bool) {
        local.loudness_normalization = v;
    }
    if let Some(m) = remote.get("loudnessMode").and_then(|v| serde_json::from_value(v.clone()).ok()) {
        local.loudness_mode = m;
    }
    if let Some(v) = remote.get("autoplayEnabled").and_then(Value::as_bool) {
        local.autoplay_enabled = v;
    }
    if let Some(a) = remote.get("doubleClickAction").and_then(|v| serde_json::from_value(v.clone()).ok()) {
        local.double_click_action = a;
    }
    if let Some(s) = remote.get("startupPlaybackContext").and_then(|v| serde_json::from_value(v.clone()).ok()) {
        local.startup_playback_context = s;
    }
    if let Some(v) = remote.get("pauseOnDeviceChange").and_then(Value::as_bool) {
        local.pause_on_device_change = v;
    }
    if let Some(sf) = remote.get("speedFx").and_then(|v| serde_json::from_value(v.clone()).ok()) {
        local.speed_fx = sf;
    }
    if let Some(v) = remote.get("defaultVolume").and_then(Value::as_i64) {
        local.default_volume = v.clamp(0, 150) as u32;
    }
    if let Some(v) = remote.get("smoothVolumeRamp").and_then(Value::as_bool) {
        local.smooth_volume_ramp = v;
    }
}

/// Applies ONLY the 5 allowlisted Discord Rich Presence keys from a remote `sync/preferences`
/// document (never touches `discordRpcClientId` or any machine-local fields).
pub fn apply_synced_discord_prefs(desktop: &mut DesktopPreferences, remote: &Map<String, Value>) {
    if let Some(v) = remote.get("discordRpcEnabled").and_then(Value::as_bool) {
        desktop.discord_rpc_enabled = v;
    }
    if let Some(t) = remote
        .get("discordRpcActivityType")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
    {
        desktop.discord_rpc_activity_type = t;
    }
    if let Some(v) = remote.get("discordRpcShowTimestamps").and_then(Value::as_bool) {
        desktop.discord_rpc_show_timestamps = v;
    }
    if let Some(v) = remote.get("discordRpcHideWhenPaused").and_then(Value::as_bool) {
        desktop.discord_rpc_hide_when_paused = v;
    }
    if let Some(v) = remote.get("discordRpcShowSourceButton").and_then(Value::as_bool) {
        desktop.discord_rpc_show_source_button = v;
    }
}

pub struct MergedFavorites {
    pub cloud_items: Map<String, Value>,
    pub cloud_tombstones: Map<String, Value>,
    pub local_upserts: Vec<FavoriteEntry>,
    pub local_deletes: Vec<String>,
}

pub fn merge_favorites(
    local: &[FavoriteEntry],
    local_tombstones: &[SyncTombstone],
    remote_doc: Option<&Map<String, Value>>,
) -> MergedFavorites {
    let mut tombstones: HashMap<String, i64> = HashMap::new();
    for t in local_tombstones {
        let ms = iso_to_epoch_ms(&t.deleted_at);
        tombstones
            .entry(parse_canonical_track_id(&t.entity_id).canonical_id)
            .and_modify(|e| *e = (*e).max(ms))
            .or_insert(ms);
    }
    if let Some(rt) = remote_doc
        .and_then(|d| d.get("tombstones"))
        .and_then(Value::as_object)
    {
        for (k, v) in rt {
            let ms = v.as_i64().unwrap_or(0);
            tombstones
                .entry(parse_canonical_track_id(k).canonical_id)
                .and_modify(|e| *e = (*e).max(ms))
                .or_insert(ms);
        }
    }

    let mut items: HashMap<String, FavoriteEntry> = HashMap::new();
    if let Some(ri) = remote_doc
        .and_then(|d| d.get("items"))
        .and_then(Value::as_object)
    {
        for (k, v) in ri {
            if let Ok(entry) = serde_json::from_value::<FavoriteEntry>(v.clone()) {
                if entry.track.source == SearchSource::Local {
                    continue;
                }
                let id = parse_canonical_track_id(k).canonical_id;
                items.insert(id, entry);
            }
        }
    }
    for l in local {
        if l.track.source == SearchSource::Local {
            continue;
        }
        let id = parse_canonical_track_id(&l.track.identifier).canonical_id;
        let l_ms = iso_to_epoch_ms(&l.favorited_at);
        match items.get(&id) {
            Some(existing) if iso_to_epoch_ms(&existing.favorited_at) >= l_ms => {}
            _ => {
                items.insert(id, l.clone());
            }
        }
    }

    let mut cloud_items = Map::new();
    let mut local_upserts = Vec::new();
    let mut local_deletes = Vec::new();

    for (id, entry) in items {
        let fav_ms = iso_to_epoch_ms(&entry.favorited_at);
        if tombstones.get(&id).is_some_and(|&del_ms| del_ms > fav_ms) {
            local_deletes.push(id);
            continue;
        }
        if let Ok(val) = serde_json::to_value(&entry) {
            if cloud_items.len() < 2000 {
                cloud_items.insert(id.clone(), val);
            }
        }
        local_upserts.push(entry);
    }

    let mut cloud_tombstones = Map::new();
    for (id, del_ms) in tombstones.into_iter().take(2000) {
        cloud_tombstones.insert(id, Value::from(del_ms));
    }

    MergedFavorites {
        cloud_items,
        cloud_tombstones,
        local_upserts,
        local_deletes,
    }
}

pub fn playlist_to_cloud_shards(pl: &Playlist, deleted_at_ms: Option<i64>) -> Vec<(String, Map<String, Value>)> {
    let cloud_tracks: Vec<Value> = pl
        .tracks
        .iter()
        .filter(|pt| pt.track.source != SearchSource::Local)
        .filter_map(|pt| {
            let track_val = sanitize_track_for_cloud(&pt.track)?;
            let mut obj = track_val.as_object()?.clone();
            obj.insert("entryId".into(), Value::String(pt.entry_id.clone()));
            obj.insert("position".into(), Value::from(pt.position as i64));
            obj.insert("addedAt".into(), Value::String(pt.added_at.clone()));
            Some(Value::Object(obj))
        })
        .collect();

    let created_ms = iso_to_epoch_ms(&pl.created_at).max(0);
    let updated_ms = iso_to_epoch_ms(&pl.updated_at).max(created_ms);
    let safe_name = pl.name.chars().take(120).collect::<String>();

    let chunks: Vec<&[Value]> = if cloud_tracks.is_empty() {
        vec![&[]]
    } else {
        cloud_tracks.chunks(PLAYLIST_SHARD_SIZE).collect()
    };
    let shard_count = chunks.len().clamp(1, 50);

    chunks
        .into_iter()
        .take(shard_count)
        .enumerate()
        .map(|(idx, chunk)| {
            let doc_id = if idx == 0 {
                pl.id.clone()
            } else {
                format!("{}__s{idx}", pl.id)
            };
            let mut m = Map::new();
            m.insert("id".into(), Value::String(doc_id.clone()));
            m.insert("name".into(), Value::String(safe_name.clone()));
            m.insert(
                "description".into(),
                pl.description
                    .as_deref()
                    .map(|s| Value::String(s.chars().take(1000).collect()))
                    .unwrap_or(Value::Null),
            );
            m.insert(
                "coverUrl".into(),
                pl.cover_url
                    .as_deref()
                    .map(|s| Value::String(s.chars().take(2048).collect()))
                    .unwrap_or(Value::Null),
            );
            m.insert(
                "sourceUrl".into(),
                pl.source_url
                    .as_deref()
                    .map(|s| Value::String(s.chars().take(2048).collect()))
                    .unwrap_or(Value::Null),
            );
            m.insert("tracks".into(), Value::Array(chunk.to_vec()));
            m.insert("shardCount".into(), Value::from(shard_count as i64));
            m.insert("shardIndex".into(), Value::from(idx as i64));
            m.insert(
                "parentId".into(),
                if idx == 0 { Value::Null } else { Value::String(pl.id.clone()) },
            );
            m.insert("createdAt".into(), Value::from(created_ms));
            m.insert("updatedAt".into(), Value::from(updated_ms));
            m.insert(
                "deletedAt".into(),
                deleted_at_ms.map(Value::from).unwrap_or(Value::Null),
            );
            (doc_id, m)
        })
        .collect()
}

pub fn cloud_doc_to_playlist(doc: &Map<String, Value>) -> Option<(Playlist, Option<i64>)> {
    let id = doc.get("id").and_then(Value::as_str)?.to_string();
    let name = doc.get("name").and_then(Value::as_str)?.to_string();
    let created_ms = doc.get("createdAt").and_then(Value::as_i64).unwrap_or(0);
    let updated_ms = doc.get("updatedAt").and_then(Value::as_i64).unwrap_or(created_ms);
    let deleted_at = doc.get("deletedAt").and_then(Value::as_i64);
    let mut tracks = Vec::new();
    if let Some(arr) = doc.get("tracks").and_then(Value::as_array) {
        for (i, item) in arr.iter().enumerate() {
            let Ok(pt) = serde_json::from_value::<PlaylistTrack>(item.clone()) else {
                if let Ok(t) = serde_json::from_value::<Track>(item.clone()) {
                    tracks.push(PlaylistTrack {
                        entry_id: item.get("entryId").and_then(Value::as_str).unwrap_or(&format!("{id}-{i}")).to_string(),
                        position: item.get("position").and_then(Value::as_u64).unwrap_or(i as u64) as u32,
                        added_at: item.get("addedAt").and_then(Value::as_str).unwrap_or(&epoch_ms_to_iso(updated_ms)).to_string(),
                        track: t,
                    });
                }
                continue;
            };
            tracks.push(pt);
        }
    }
    let total_duration_ms: f64 = tracks.iter().map(|t| t.track.duration_ms.max(0.0)).sum();
    Some((
        Playlist {
            id,
            name,
            description: doc.get("description").and_then(Value::as_str).map(str::to_string),
            cover_url: doc.get("coverUrl").and_then(Value::as_str).map(str::to_string),
            track_count: tracks.len() as u64,
            total_duration_ms,
            source_url: doc.get("sourceUrl").and_then(Value::as_str).map(str::to_string),
            created_at: epoch_ms_to_iso(created_ms),
            updated_at: epoch_ms_to_iso(updated_ms),
            tracks,
        },
        deleted_at,
    ))
}

/// Reassembles primary playlist documents with any child shards (`parentId != null`),
/// appending child shard tracks sorted by `shardIndex` ascending in exact order.
pub fn reassemble_playlist_shards(
    remote_map: &HashMap<String, Map<String, Value>>,
) -> HashMap<String, (Playlist, Option<i64>)> {
    let mut children_by_parent: HashMap<String, Vec<(i64, Vec<PlaylistTrack>)>> = HashMap::new();
    for rd in remote_map.values() {
        let Some(parent_id) = rd.get("parentId").and_then(Value::as_str) else {
            continue;
        };
        let shard_idx = rd.get("shardIndex").and_then(Value::as_i64).unwrap_or(0);
        if let Some((child_pl, _)) = cloud_doc_to_playlist(rd) {
            children_by_parent
                .entry(parent_id.to_string())
                .or_default()
                .push((shard_idx, child_pl.tracks));
        }
    }

    let mut out = HashMap::new();
    for (rid, rd) in remote_map {
        if rd.get("parentId").is_some_and(|v| !v.is_null()) {
            continue;
        }
        let Some((mut pl, deleted_at)) = cloud_doc_to_playlist(rd) else {
            continue;
        };
        if let Some(mut shards) = children_by_parent.remove(rid) {
            shards.sort_by_key(|(idx, _)| *idx);
            for (_, mut extra_tracks) in shards {
                pl.tracks.append(&mut extra_tracks);
            }
            pl.track_count = pl.tracks.len() as u64;
            pl.total_duration_ms = pl.tracks.iter().map(|t| t.track.duration_ms.max(0.0)).sum();
        }
        out.insert(rid.clone(), (pl, deleted_at));
    }
    out
}

pub fn merge_history_month(
    month: &str,
    local_sessions: &[ExportedHistorySession],
    remote_doc: Option<&Map<String, Value>>,
    now_ms: i64,
) -> (Map<String, Value>, Vec<ExportedHistorySession>) {
    let mut merged: HashMap<String, ExportedHistorySession> = HashMap::new();
    if let Some(rs) = remote_doc
        .and_then(|d| d.get("sessions"))
        .and_then(Value::as_object)
    {
        for (sid, val) in rs {
            if let Ok(sess) = serde_json::from_value::<ExportedHistorySession>(val.clone()) {
                if sess.track.source != SearchSource::Local {
                    merged.insert(sid.clone(), sess);
                }
            }
        }
    }
    for ls in local_sessions {
        if ls.track.source == SearchSource::Local {
            continue;
        }
        merged
            .entry(ls.play_session_id.clone())
            .and_modify(|existing| {
                existing.listened_ms = existing.listened_ms.max(ls.listened_ms);
                existing.counted_play = existing.counted_play || ls.counted_play;
                if ls.track.duration_ms > existing.track.duration_ms {
                    existing.track.duration_ms = ls.track.duration_ms;
                }
            })
            .or_insert_with(|| ls.clone());
    }

    let mut sessions_map = Map::new();
    let mut total_plays = 0i64;
    let mut total_listened_ms = 0i64;
    let mut apply_vec = Vec::with_capacity(merged.len());
    for (sid, sess) in merged.into_iter().take(3000) {
        if sess.counted_play {
            total_plays += 1;
        }
        total_listened_ms += sess.listened_ms.max(0);
        if let Ok(val) = serde_json::to_value(&sess) {
            sessions_map.insert(sid, val);
        }
        apply_vec.push(sess);
    }

    let mut doc = Map::new();
    doc.insert("month".into(), Value::String(month.to_string()));
    doc.insert("sessions".into(), Value::Object(sessions_map));
    doc.insert(
        "summary".into(),
        serde_json::json!({
            "totalPlays": total_plays,
            "totalListenedMs": total_listened_ms,
            "sessionCount": apply_vec.len() as i64,
        }),
    );
    doc.insert("updatedAt".into(), Value::from(now_ms));
    (doc, apply_vec)
}

pub fn merge_eq_and_meta(
    local: &ExportedEqAndMeta,
    eq_tombs: &[SyncTombstone],
    vol_tombs: &[SyncTombstone],
    remote_doc: Option<&Map<String, Value>>,
    now_ms: i64,
) -> (Map<String, Value>, ExportedEqAndMeta, Vec<String>, Vec<String>) {
    let mut tomb_eq: HashMap<String, i64> = eq_tombs
        .iter()
        .map(|t| (t.entity_id.to_ascii_lowercase(), iso_to_epoch_ms(&t.deleted_at)))
        .collect();
    let mut tomb_vol: HashMap<String, i64> = vol_tombs
        .iter()
        .map(|t| (t.entity_id.clone(), iso_to_epoch_ms(&t.deleted_at)))
        .collect();

    if let Some(rt) = remote_doc.and_then(|d| d.get("tombstones")).and_then(Value::as_object) {
        if let Some(m) = rt.get("eq").and_then(Value::as_object) {
            for (k, v) in m {
                let ms = v.as_i64().unwrap_or(0);
                tomb_eq.entry(k.to_ascii_lowercase()).and_modify(|e| *e = (*e).max(ms)).or_insert(ms);
            }
        }
        if let Some(m) = rt.get("vol").and_then(Value::as_object) {
            for (k, v) in m {
                let ms = v.as_i64().unwrap_or(0);
                tomb_vol.entry(k.clone()).and_modify(|e| *e = (*e).max(ms)).or_insert(ms);
            }
        }
    }

    let mut eq_map: HashMap<String, ExportedEqPreset> = HashMap::new();
    if let Some(rm) = remote_doc.and_then(|d| d.get("customEqPresets")).and_then(Value::as_object) {
        for (k, v) in rm {
            if let Ok(p) = serde_json::from_value::<ExportedEqPreset>(v.clone()) {
                eq_map.insert(k.to_ascii_lowercase(), p);
            }
        }
    }
    for p in &local.custom_eq_presets {
        let key = p.name.trim().to_ascii_lowercase();
        let ms = iso_to_epoch_ms(&p.updated_at);
        match eq_map.get(&key) {
            Some(ex) if iso_to_epoch_ms(&ex.updated_at) >= ms => {}
            _ => {
                eq_map.insert(key, p.clone());
            }
        }
    }

    let mut cloud_eq = Map::new();
    let mut final_eq = Vec::new();
    let mut del_eq = Vec::new();
    for (k, p) in eq_map {
        if tomb_eq.get(&k).is_some_and(|&d| d > iso_to_epoch_ms(&p.updated_at)) {
            del_eq.push(p.name);
            continue;
        }
        if cloud_eq.len() < 100 {
            if let Ok(v) = serde_json::to_value(&p) {
                cloud_eq.insert(k, v);
            }
        }
        final_eq.push(p);
    }

    let mut vol_map: HashMap<String, ExportedTrackVolume> = HashMap::new();
    if let Some(rm) = remote_doc.and_then(|d| d.get("trackVolumes")).and_then(Value::as_object) {
        for (k, v) in rm {
            if let Ok(tv) = serde_json::from_value::<ExportedTrackVolume>(v.clone()) {
                vol_map.insert(k.clone(), tv);
            }
        }
    }
    for tv in &local.track_volumes {
        let ms = iso_to_epoch_ms(&tv.updated_at);
        match vol_map.get(&tv.track_identifier) {
            Some(ex) if iso_to_epoch_ms(&ex.updated_at) >= ms => {}
            _ => {
                vol_map.insert(tv.track_identifier.clone(), tv.clone());
            }
        }
    }

    let mut cloud_vol = Map::new();
    let mut final_vol = Vec::new();
    let mut del_vol = Vec::new();
    for (k, tv) in vol_map {
        if tomb_vol.get(&k).is_some_and(|&d| d > iso_to_epoch_ms(&tv.updated_at)) {
            del_vol.push(k);
            continue;
        }
        if cloud_vol.len() < 2000 {
            if let Ok(v) = serde_json::to_value(&tv) {
                cloud_vol.insert(k, v);
            }
        }
        final_vol.push(tv);
    }

    let mut sh_combined: Vec<SearchHistoryItem> = local.search_history.clone();
    if let Some(arr) = remote_doc.and_then(|d| d.get("searchHistory")).and_then(Value::as_array) {
        for item in arr {
            if let Ok(si) = serde_json::from_value::<SearchHistoryItem>(item.clone()) {
                sh_combined.push(si);
            }
        }
    }
    sh_combined.sort_by(|a, b| iso_to_epoch_ms(&b.searched_at).cmp(&iso_to_epoch_ms(&a.searched_at)));
    let mut seen_q = HashSet::new();
    let mut final_sh = Vec::new();
    for s in sh_combined {
        let key = s.query.trim().to_ascii_lowercase();
        if !key.is_empty() && seen_q.insert(key) {
            final_sh.push(s);
            if final_sh.len() >= 50 {
                break;
            }
        }
    }

    let mut dismissed: HashMap<String, String> = local.dismissed_track_ids.clone();
    if let Some(rm) = remote_doc.and_then(|d| d.get("dismissedTrackIds")).and_then(Value::as_object) {
        for (k, v) in rm {
            if let Some(ts) = v.as_str() {
                dismissed.entry(k.clone()).or_insert_with(|| ts.to_string());
            }
        }
    }
    let mut cloud_dismissed = Map::new();
    for (k, v) in dismissed.iter().take(1000) {
        cloud_dismissed.insert(k.clone(), Value::String(v.clone()));
    }

    let tomb_eq_map: Map<String, Value> = tomb_eq.into_iter().take(500).map(|(k, v)| (k, Value::from(v))).collect();
    let tomb_vol_map: Map<String, Value> = tomb_vol.into_iter().take(1500).map(|(k, v)| (k, Value::from(v))).collect();

    let mut doc = Map::new();
    doc.insert("customEqPresets".into(), Value::Object(cloud_eq));
    doc.insert("trackVolumes".into(), Value::Object(cloud_vol));
    doc.insert("searchHistory".into(), serde_json::to_value(&final_sh).unwrap_or_else(|_| Value::Array(vec![])));
    doc.insert("dismissedTrackIds".into(), Value::Object(cloud_dismissed));
    doc.insert(
        "tombstones".into(),
        serde_json::json!({ "eq": tomb_eq_map, "vol": tomb_vol_map }),
    );
    doc.insert("updatedAt".into(), Value::from(now_ms));

    (
        doc,
        ExportedEqAndMeta {
            custom_eq_presets: final_eq,
            track_volumes: final_vol,
            search_history: final_sh,
            dismissed_track_ids: dismissed,
        },
        del_eq,
        del_vol,
    )
}

pub fn session_to_cloud_doc(s: &PlaybackSession, now_ms: i64) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert(
        "currentTrack".into(),
        s.current_track.as_ref().and_then(sanitize_track_for_cloud).unwrap_or(Value::Null),
    );
    m.insert("positionMs".into(), Value::from(s.position_ms.max(0.0)));
    let upcoming: Vec<Value> = s.upcoming.iter().filter_map(sanitize_track_for_cloud).take(50).collect();
    let previous: Vec<Value> = s.previous.iter().filter_map(sanitize_track_for_cloud).take(20).collect();
    m.insert("upcoming".into(), Value::Array(upcoming));
    m.insert("previous".into(), Value::Array(previous));
    let loop_str = match s.loop_mode {
        LoopMode::Off => "off",
        LoopMode::Track => "track",
        LoopMode::Queue => "queue",
    };
    m.insert("loopMode".into(), Value::String(loop_str.into()));
    m.insert("autoplay".into(), Value::Bool(s.autoplay));
    m.insert("volume".into(), Value::from(s.volume.min(150) as i64));
    m.insert("updatedAt".into(), Value::from(now_ms));
    m
}

pub fn cloud_doc_to_session(doc: &Map<String, Value>) -> Option<PlaybackSession> {
    let current_track: Option<Track> = doc
        .get("currentTrack")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let upcoming: Vec<Track> = doc
        .get("upcoming")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| serde_json::from_value(v.clone()).ok()).collect())
        .unwrap_or_default();
    let previous: Vec<Track> = doc
        .get("previous")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| serde_json::from_value(v.clone()).ok()).collect())
        .unwrap_or_default();
    let loop_mode = match doc.get("loopMode").and_then(Value::as_str).unwrap_or("off") {
        "track" => LoopMode::Track,
        "queue" => LoopMode::Queue,
        _ => LoopMode::Off,
    };
    let updated_ms = doc.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
    Some(PlaybackSession {
        current_track,
        upcoming,
        previous,
        position_ms: doc.get("positionMs").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        loop_mode,
        volume: doc.get("volume").and_then(Value::as_i64).unwrap_or(80).clamp(0, 150) as u32,
        autoplay: doc.get("autoplay").and_then(Value::as_bool).unwrap_or(true),
        eq_preset: "flat".to_string(),
        eq_bands: Vec::new(),
        active_filters: Vec::new(),
        speed_fx: spotibai_core::SpeedFxPrefs::default(),
        updated_at: epoch_ms_to_iso(updated_ms),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn playlist_1600_tracks_shards_and_reassembles_in_order() {
        let tracks: Vec<PlaylistTrack> = (0..1600)
            .map(|i| PlaylistTrack {
                entry_id: format!("e-{i}"),
                position: i as u32,
                added_at: "2026-12-29T00:00:00Z".into(),
                track: Track {
                    queue_item_id: None,
                    encoded: "enc".into(),
                    identifier: format!("yt:t{i:010}"),
                    title: format!("Track {i}"),
                    author: "Artist".into(),
                    duration_ms: 1000.0,
                    is_stream: false,
                    is_seekable: true,
                    uri: None,
                    artwork_url: None,
                    source: SearchSource::Ytmusic,
                    isrc: None,
                    album: None,
                    artist_browse_id: None,
                    local_path: None,
                    requester: None,
                    loudness_db: None,
                    replay_gain_db: None,
                },
            })
            .collect();
        let pl = Playlist {
            id: "big-pl".into(),
            name: "Big Playlist".into(),
            description: None,
            cover_url: None,
            track_count: tracks.len() as u64,
            total_duration_ms: 1_600_000.0,
            source_url: None,
            created_at: "2026-12-29T00:00:00Z".into(),
            updated_at: "2026-12-29T00:01:00Z".into(),
            tracks,
        };
        let shards = playlist_to_cloud_shards(&pl, None);
        assert_eq!(shards.len(), 2);
        assert_eq!(shards[0].0, "big-pl");
        assert_eq!(shards[1].0, "big-pl__s1");
        assert_eq!(shards[1].1["parentId"], "big-pl");
        assert_eq!(shards[0].1["shardCount"], 2);

        let map: HashMap<String, Map<String, Value>> = shards.into_iter().collect();
        let reassembled = reassemble_playlist_shards(&map);
        assert_eq!(reassembled.len(), 1);
        let (out, del) = reassembled.get("big-pl").unwrap();
        assert!(del.is_none());
        assert_eq!(out.tracks.len(), 1600);
        assert_eq!(out.track_count, 1600);
        assert_eq!(out.tracks[0].entry_id, "e-0");
        assert_eq!(out.tracks[1499].entry_id, "e-1499");
        assert_eq!(out.tracks[1500].entry_id, "e-1500");
        assert_eq!(out.tracks[1599].entry_id, "e-1599");
    }
}
