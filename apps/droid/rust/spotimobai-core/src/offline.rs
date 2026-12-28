use crate::models::DEFAULT_USER_AGENT;
use futures_util::TryStreamExt;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

pub const OFFLINE_DIR_NAME: &str = "offline-songs";
pub const INDEX_FILE_NAME: &str = "index.json";
pub const MAX_OFFLINE_SONG_BYTES: u64 = 250 * 1024 * 1024;
pub const MAX_OFFLINE_ART_BYTES: usize = 4 * 1024 * 1024;

fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_u64_lenient<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<serde_json::Number>::deserialize(deserializer)?;
    Ok(opt
        .and_then(|n| {
            n.as_u64().or_else(|| {
                n.as_f64()
                    .filter(|f| f.is_finite() && *f >= 0.0)
                    .map(|f| f.round() as u64)
            })
        })
        .unwrap_or(0))
}

fn deserialize_default_source<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    match opt {
        Some(s) if !s.trim().is_empty() => Ok(s),
        _ => Ok(default_source()),
    }
}

fn default_source() -> String {
    "youtube".to_string()
}

fn deserialize_default_true<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<bool>::deserialize(deserializer)?.unwrap_or(true))
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineTrackInput {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub identifier: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub title: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub author: String,
    #[serde(default, deserialize_with = "deserialize_u64_lenient")]
    pub duration_ms: u64,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub artwork_url: Option<String>,
    #[serde(
        default = "default_source",
        deserialize_with = "deserialize_default_source"
    )]
    pub source: String,
    #[serde(default)]
    pub isrc: Option<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub encoded: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub is_stream: bool,
    #[serde(
        default = "default_true",
        deserialize_with = "deserialize_default_true"
    )]
    pub is_seekable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineTrackRecord {
    pub cache_key: String,
    pub file_name: String,
    #[serde(default)]
    pub artwork_file_name: Option<String>,
    pub content_type: String,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default)]
    pub bitrate_kbps: Option<i64>,
    #[serde(default)]
    pub sample_rate: Option<i64>,
    #[serde(default)]
    pub itag: Option<i64>,
    #[serde(default)]
    pub loudness_db: Option<f64>,
    pub size_bytes: u64,
    pub cached_at_ms: u64,
    pub last_accessed_at_ms: u64,
    pub track: OfflineTrackInput,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineTrackResponse {
    #[serde(flatten)]
    pub record: OfflineTrackRecord,
    pub offline_artwork_url: Option<String>,
}

impl OfflineTrackResponse {
    pub fn from_record(record: OfflineTrackRecord, port: u16) -> Self {
        let offline_artwork_url = record
            .artwork_file_name
            .as_ref()
            .filter(|name| !name.is_empty())
            .map(|name| format!("http://127.0.0.1:{port}/api/offline/art/{name}"));
        Self {
            record,
            offline_artwork_url,
        }
    }
}

pub fn offline_dir(files_dir: &Path) -> PathBuf {
    files_dir.join(OFFLINE_DIR_NAME)
}

fn is_valid_yt_id(candidate: &str) -> bool {
    candidate.len() == 11
        && candidate
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn extract_youtube_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    for prefix in ["yt:", "ytmusic:", "youtube:"] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            if is_valid_yt_id(rest) {
                return Some(rest.to_string());
            }
        }
    }
    if is_valid_yt_id(trimmed) {
        return Some(trimmed.to_string());
    }
    if let Ok(parsed) = url::Url::parse(trimmed) {
        let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
        if host == "youtu.be" || host.ends_with(".youtu.be") {
            if let Some(seg) = parsed.path_segments().and_then(|mut s| s.next()) {
                if is_valid_yt_id(seg) {
                    return Some(seg.to_string());
                }
            }
        }
        if host.contains("youtube.com") {
            for (k, v) in parsed.query_pairs() {
                if k == "v" && is_valid_yt_id(&v) {
                    return Some(v.into_owned());
                }
            }
            let segs: Vec<&str> = parsed
                .path_segments()
                .map(|s| s.collect())
                .unwrap_or_default();
            if segs.len() >= 2 && (segs[0] == "shorts" || segs[0] == "embed") && is_valid_yt_id(segs[1]) {
                return Some(segs[1].to_string());
            }
        }
    }
    None
}

pub fn compute_cache_key(identifier: &str, uri: Option<&str>) -> String {
    let canonical = extract_youtube_id(identifier)
        .or_else(|| uri.and_then(extract_youtube_id))
        .map(|yt_id| format!("yt:{yt_id}"))
        .unwrap_or_else(|| {
            let id = identifier.trim();
            if !id.is_empty() {
                id.to_string()
            } else {
                uri.unwrap_or("").trim().to_string()
            }
        });
    let mut hasher = Sha256::new();
    hasher.update(canonical.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("song-{}", &digest[..20])
}

pub fn matches_track(rec: &OfflineTrackRecord, identifier: &str, uri: &str) -> bool {
    let id_trim = identifier.trim();
    let uri_trim = uri.trim();

    if !id_trim.is_empty() && rec.track.identifier.trim() == id_trim {
        return true;
    }
    if !uri_trim.is_empty()
        && rec
            .track
            .uri
            .as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty())
            == Some(uri_trim)
    {
        return true;
    }

    let query_yt = extract_youtube_id(id_trim).or_else(|| extract_youtube_id(uri_trim));
    if let Some(q_yt) = query_yt {
        let rec_yt = extract_youtube_id(&rec.track.identifier)
            .or_else(|| rec.track.uri.as_deref().and_then(extract_youtube_id));
        if rec_yt.as_deref() == Some(q_yt.as_str()) {
            return true;
        }
    }

    false
}

pub fn read_index(dir: &Path) -> Vec<OfflineTrackRecord> {
    let index_path = dir.join(INDEX_FILE_NAME);
    let Ok(raw) = std::fs::read_to_string(index_path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<OfflineTrackRecord>>(&raw).unwrap_or_default()
}

pub fn write_index_atomic(dir: &Path, records: &[OfflineTrackRecord]) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Failed creating offline dir: {e}"))?;
    let tmp_path = dir.join(format!("{INDEX_FILE_NAME}.tmp"));
    let final_path = dir.join(INDEX_FILE_NAME);
    let data = serde_json::to_vec_pretty(records)
        .map_err(|e| format!("Failed serializing offline index: {e}"))?;
    std::fs::write(&tmp_path, &data)
        .map_err(|e| format!("Failed writing offline index temp file: {e}"))?;
    std::fs::rename(&tmp_path, &final_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("Failed committing offline index: {e}")
    })?;
    Ok(())
}

pub fn find_offline_track(
    dir: &Path,
    identifier: &str,
    uri: &str,
) -> Option<(OfflineTrackRecord, PathBuf)> {
    if identifier.trim().is_empty() && uri.trim().is_empty() {
        return None;
    }
    let records = read_index(dir);
    for rec in records {
        if matches_track(&rec, identifier, uri) {
            let audio_path = dir.join(&rec.file_name);
            if let Ok(meta) = std::fs::metadata(&audio_path) {
                if meta.is_file() && meta.len() > 0 {
                    return Some((rec, audio_path));
                }
            }
        }
    }
    None
}

pub fn list_existing_records(dir: &Path) -> Vec<OfflineTrackRecord> {
    read_index(dir)
        .into_iter()
        .filter(|rec| {
            let p = dir.join(&rec.file_name);
            std::fs::metadata(&p)
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false)
        })
        .collect()
}

pub fn upsert_record(
    dir: &Path,
    lock: &Mutex<()>,
    record: OfflineTrackRecord,
) -> Result<(), String> {
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let existing = read_index(dir);
    let mut updated: Vec<OfflineTrackRecord> = Vec::with_capacity(existing.len() + 1);
    let rec_uri = record.track.uri.as_deref().unwrap_or("");
    for old in existing {
        let is_same = old.cache_key == record.cache_key
            || matches_track(&old, &record.track.identifier, rec_uri);
        if is_same {
            if old.file_name != record.file_name {
                let _ = std::fs::remove_file(dir.join(&old.file_name));
            }
            if old.artwork_file_name != record.artwork_file_name {
                if let Some(ref old_art) = old.artwork_file_name {
                    let _ = std::fs::remove_file(dir.join(old_art));
                }
            }
            continue;
        }
        updated.push(old);
    }
    updated.insert(0, record);
    write_index_atomic(dir, &updated)
}

pub fn remove_by_key(dir: &Path, lock: &Mutex<()>, key: &str) -> Result<bool, String> {
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let existing = read_index(dir);
    let key_trim = key.trim();
    let mut kept: Vec<OfflineTrackRecord> = Vec::with_capacity(existing.len());
    let mut removed = false;

    for rec in existing {
        if rec.cache_key == key_trim || matches_track(&rec, key_trim, "") {
            removed = true;
            let _ = std::fs::remove_file(dir.join(&rec.file_name));
            if let Some(ref art) = rec.artwork_file_name {
                let _ = std::fs::remove_file(dir.join(art));
            }
            continue;
        }
        kept.push(rec);
    }

    if removed {
        write_index_atomic(dir, &kept)?;
    }
    Ok(removed)
}

pub fn clear_all(dir: &Path, lock: &Mutex<()>) -> Result<usize, String> {
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let existing = read_index(dir);
    let count = existing.len();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with("song-") || name_str.starts_with("art-") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    write_index_atomic(dir, &[])?;
    Ok(count)
}

pub fn resolve_art_file(dir: &Path, file_name: &str) -> Option<PathBuf> {
    if file_name.is_empty()
        || !file_name.starts_with("art-")
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains("..")
    {
        return None;
    }
    Some(dir.join(file_name))
}

pub fn guess_art_mime(file_name: &str) -> &'static str {
    let lower = file_name.to_ascii_lowercase();
    if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else {
        "image/jpeg"
    }
}

pub fn extension_for_audio(content_type: &str, url: &str) -> &'static str {
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("webm") {
        return "webm";
    }
    if ct.contains("mp4") || ct.contains("m4a") || ct.contains("aac") {
        return "m4a";
    }
    if ct.contains("mpeg") || ct.contains("mp3") {
        return "mp3";
    }
    if ct.contains("ogg") || ct.contains("opus") {
        return "ogg";
    }
    if ct.contains("flac") {
        return "flac";
    }
    if ct.contains("wav") {
        return "wav";
    }
    let lower_url = url.to_ascii_lowercase();
    if lower_url.contains(".webm") {
        "webm"
    } else if lower_url.contains(".m4a") || lower_url.contains(".mp4") {
        "m4a"
    } else if lower_url.contains(".mp3") {
        "mp3"
    } else if lower_url.contains(".ogg") {
        "ogg"
    } else {
        "audio"
    }
}

pub async fn download_artwork_best_effort(
    client: &Client,
    dir: &Path,
    cache_key: &str,
    artwork_url: Option<&str>,
) -> Option<String> {
    let raw_url = artwork_url?.trim();
    if !raw_url.starts_with("http://") && !raw_url.starts_with("https://") {
        return None;
    }

    let resp = tokio::time::timeout(
        Duration::from_secs(8),
        client
            .get(raw_url)
            .header("User-Agent", DEFAULT_USER_AGENT)
            .header("Accept", "image/*")
            .send(),
    )
    .await
    .ok()?
    .ok()?;

    if !resp.status().is_success() {
        return None;
    }

    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_ascii_lowercase();
    if !ct.starts_with("image/") {
        return None;
    }

    let ext = if ct.contains("png") {
        "png"
    } else if ct.contains("webp") {
        "webp"
    } else if ct.contains("gif") {
        "gif"
    } else {
        "jpg"
    };

    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Ok(Some(chunk)) = stream.try_next().await {
        if buf.len().saturating_add(chunk.len()) > MAX_OFFLINE_ART_BYTES {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    if buf.is_empty() {
        return None;
    }

    let hash_part = cache_key.strip_prefix("song-").unwrap_or(cache_key);
    let art_name = format!("art-{hash_part}.{ext}");
    let tmp_path = dir.join(format!("{art_name}.part"));
    let final_path = dir.join(&art_name);

    let mut file = tokio::fs::File::create(&tmp_path).await.ok()?;
    if file.write_all(&buf).await.is_err() || file.flush().await.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return None;
    }
    drop(file);
    if tokio::fs::rename(&tmp_path, &final_path).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return None;
    }
    Some(art_name)
}

pub fn measure_offline_storage(dir: &Path) -> (usize, u64) {
    let records = list_existing_records(dir);
    let mut total_bytes: u64 = 0;
    for rec in &records {
        if let Ok(meta) = std::fs::metadata(dir.join(&rec.file_name)) {
            total_bytes = total_bytes.saturating_add(meta.len());
        } else {
            total_bytes = total_bytes.saturating_add(rec.size_bytes);
        }
    }
    (records.len(), total_bytes)
}
