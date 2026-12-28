use crate::models::{now_millis, LiveBgMeta};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub const LIVE_BG_SUBDIR: &str = "live-backgrounds";
pub const ACTIVE_MANIFEST_NAME: &str = "active.json";
pub const MAX_VIDEO_BYTES: u64 = 100 * 1024 * 1024; // 100 MB
pub const MAX_IMAGE_BYTES: u64 = 25 * 1024 * 1024; // 25 MB

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedMedia {
    pub mime: &'static str,
    pub ext: &'static str,
    pub media_type: &'static str, // "image" | "video"
    pub animated: bool,
}

impl DetectedMedia {
    pub fn max_bytes(&self) -> u64 {
        if self.media_type == "video" {
            MAX_VIDEO_BYTES
        } else {
            MAX_IMAGE_BYTES
        }
    }
}

/// Validates media content via magic bytes (never trusting file extensions).
pub fn detect_media_magic(header: &[u8]) -> Option<DetectedMedia> {
    if header.len() < 4 {
        return None;
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if header.len() >= 8
        && header[0] == 0x89
        && header[1] == 0x50
        && header[2] == 0x4E
        && header[3] == 0x47
        && header[4] == 0x0D
        && header[5] == 0x0A
        && header[6] == 0x1A
        && header[7] == 0x0A
    {
        return Some(DetectedMedia {
            mime: "image/png",
            ext: "png",
            media_type: "image",
            animated: false,
        });
    }

    // JPEG: FF D8 FF
    if header[0] == 0xFF && header[1] == 0xD8 && header[2] == 0xFF {
        return Some(DetectedMedia {
            mime: "image/jpeg",
            ext: "jpg",
            media_type: "image",
            animated: false,
        });
    }

    // GIF: GIF87a / GIF89a
    if header.len() >= 6 && (&header[0..6] == b"GIF87a" || &header[0..6] == b"GIF89a") {
        return Some(DetectedMedia {
            mime: "image/gif",
            ext: "gif",
            media_type: "image",
            animated: true,
        });
    }

    // WebP: RIFF....WEBP (animated if ANIM chunk appears in header)
    if header.len() >= 12 && &header[0..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        let animated = header.windows(4).any(|w| w == b"ANIM");
        return Some(DetectedMedia {
            mime: "image/webp",
            ext: "webp",
            media_type: "image",
            animated,
        });
    }

    // MP4 / M4V / QuickTime ISO BMFF: ....ftyp
    if header.len() >= 12 && &header[4..8] == b"ftyp" {
        return Some(DetectedMedia {
            mime: "video/mp4",
            ext: "mp4",
            media_type: "video",
            animated: true,
        });
    }

    // WebM / Matroska EBML header: 1A 45 DF A3
    if header[0] == 0x1A && header[1] == 0x45 && header[2] == 0xDF && header[3] == 0xA3 {
        return Some(DetectedMedia {
            mime: "video/webm",
            ext: "webm",
            media_type: "video",
            animated: true,
        });
    }

    None
}

pub fn live_bg_dir(files_dir: &Path) -> PathBuf {
    files_dir.join(LIVE_BG_SUBDIR)
}

/// Resolves a filename inside `bg_dir`, rejecting any path traversal attempts.
pub fn resolve_bg_file(bg_dir: &Path, file_name: &str) -> Option<PathBuf> {
    if file_name.is_empty()
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains("..")
        || file_name.starts_with('.')
    {
        return None;
    }
    Some(bg_dir.join(file_name))
}

pub fn guess_mime_from_name(file_name: &str) -> &'static str {
    let lower = file_name.to_ascii_lowercase();
    if lower.ends_with(".mp4") || lower.ends_with(".m4v") {
        "video/mp4"
    } else if lower.ends_with(".webm") {
        "video/webm"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else {
        "application/octet-stream"
    }
}

/// Streams a background media file from any synchronous `Read` (e.g., detached Android SAF FD),
/// validates magic bytes on the first 4 KB, enforces size limits, persists atomically,
/// cleans up superseded `bg-*` files, and updates `active.json`.
pub fn import_from_reader<R: Read>(bg_dir: &Path, mut reader: R) -> Result<LiveBgMeta, String> {
    std::fs::create_dir_all(bg_dir)
        .map_err(|e| format!("Could not create live background directory: {e}"))?;

    let tmp_path = bg_dir.join(format!("import-{}.part", uuid::Uuid::new_v4()));
    let mut tmp_file = std::fs::File::create(&tmp_path)
        .map_err(|e| format!("Could not create temporary background file: {e}"))?;

    let mut header_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut detected: Option<DetectedMedia> = None;
    let mut hasher = Sha256::new();
    let mut total_bytes: u64 = 0;
    let mut buf = [0u8; 64 * 1024];

    let result: Result<DetectedMedia, String> = (|| {
        loop {
            let n = reader
                .read(&mut buf)
                .map_err(|e| format!("Failed reading background media: {e}"))?;
            if n == 0 {
                break;
            }
            let chunk = &buf[..n];

            if header_buf.len() < 4096 {
                let take = (4096 - header_buf.len()).min(chunk.len());
                header_buf.extend_from_slice(&chunk[..take]);
            }

            if detected.is_none() && header_buf.len() >= 16 {
                let media = detect_media_magic(&header_buf).ok_or_else(|| {
                    "Unsupported file format. Choose MP4, WebM, GIF, WebP, PNG, or JPEG.".to_string()
                })?;
                detected = Some(media);
            }

            total_bytes = total_bytes.saturating_add(n as u64);
            let limit = detected
                .as_ref()
                .map(|m| m.max_bytes())
                .unwrap_or(MAX_VIDEO_BYTES);
            if total_bytes > limit {
                let max_mb = limit / (1024 * 1024);
                return Err(format!(
                    "Background file exceeds the {max_mb} MB size limit."
                ));
            }

            hasher.update(chunk);
            tmp_file
                .write_all(chunk)
                .map_err(|e| format!("Failed writing background file: {e}"))?;
        }

        if total_bytes == 0 {
            return Err("Selected background file is empty.".to_string());
        }

        // Re-check with full header_buf (catches small files < 16 bytes or WebP ANIM chunk)
        let media = detect_media_magic(&header_buf).ok_or_else(|| {
            "Unsupported file format. Choose MP4, WebM, GIF, WebP, PNG, or JPEG.".to_string()
        })?;
        if total_bytes > media.max_bytes() {
            let max_mb = media.max_bytes() / (1024 * 1024);
            return Err(format!(
                "Background file exceeds the {max_mb} MB size limit."
            ));
        }

        tmp_file
            .flush()
            .map_err(|e| format!("Failed flushing background file: {e}"))?;
        Ok(media)
    })();

    drop(tmp_file);

    let media = match result {
        Ok(m) => m,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(e);
        }
    };

    let digest = hex::encode(hasher.finalize());
    let file_name = format!("bg-{}.{}", &digest[..12], media.ext);
    let final_path = bg_dir.join(&file_name);

    if final_path.exists() {
        let _ = std::fs::remove_file(&final_path);
    }
    if let Err(e) = std::fs::rename(&tmp_path, &final_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed finalizing background file: {e}"));
    }

    cleanup_old_bg_files(bg_dir, &file_name);

    let meta = LiveBgMeta {
        file_name,
        mime: media.mime.to_string(),
        media_type: media.media_type.to_string(),
        size_bytes: total_bytes,
        updated_at_ms: now_millis(),
        animated: media.animated,
    };

    write_active_manifest(bg_dir, &meta)?;
    Ok(meta)
}

/// Async streaming variant of `import_from_reader` for HTTP `POST /api/bg/upload`.
pub async fn import_from_stream<S, E>(bg_dir: &Path, mut stream: S) -> Result<LiveBgMeta, String>
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
    E: std::fmt::Display,
{
    tokio::fs::create_dir_all(bg_dir)
        .await
        .map_err(|e| format!("Could not create live background directory: {e}"))?;

    let tmp_path = bg_dir.join(format!("import-{}.part", uuid::Uuid::new_v4()));
    let mut tmp_file = tokio::fs::File::create(&tmp_path)
        .await
        .map_err(|e| format!("Could not create temporary background file: {e}"))?;

    let mut header_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut detected: Option<DetectedMedia> = None;
    let mut hasher = Sha256::new();
    let mut total_bytes: u64 = 0;

    let result: Result<DetectedMedia, String> = async {
        use tokio::io::AsyncWriteExt;

        while let Some(item) = stream.next().await {
            let chunk = item.map_err(|e| format!("Upload stream error: {e}"))?;
            if chunk.is_empty() {
                continue;
            }
            if header_buf.len() < 4096 {
                let take = (4096 - header_buf.len()).min(chunk.len());
                header_buf.extend_from_slice(&chunk[..take]);
            }
            if detected.is_none() && header_buf.len() >= 16 {
                let media = detect_media_magic(&header_buf).ok_or_else(|| {
                    "Unsupported file format. Choose MP4, WebM, GIF, WebP, PNG, or JPEG.".to_string()
                })?;
                detected = Some(media);
            }
            total_bytes = total_bytes.saturating_add(chunk.len() as u64);
            let limit = detected
                .as_ref()
                .map(|m| m.max_bytes())
                .unwrap_or(MAX_VIDEO_BYTES);
            if total_bytes > limit {
                let max_mb = limit / (1024 * 1024);
                return Err(format!(
                    "Background file exceeds the {max_mb} MB size limit."
                ));
            }
            hasher.update(&chunk);
            tmp_file
                .write_all(&chunk)
                .await
                .map_err(|e| format!("Failed writing uploaded background: {e}"))?;
        }

        if total_bytes == 0 {
            return Err("Uploaded background file is empty.".to_string());
        }
        let media = detect_media_magic(&header_buf).ok_or_else(|| {
            "Unsupported file format. Choose MP4, WebM, GIF, WebP, PNG, or JPEG.".to_string()
        })?;
        if total_bytes > media.max_bytes() {
            let max_mb = media.max_bytes() / (1024 * 1024);
            return Err(format!(
                "Background file exceeds the {max_mb} MB size limit."
            ));
        }
        tmp_file
            .flush()
            .await
            .map_err(|e| format!("Failed flushing uploaded background: {e}"))?;
        Ok(media)
    }
    .await;

    drop(tmp_file);

    let media = match result {
        Ok(m) => m,
        Err(e) => {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(e);
        }
    };

    let digest = hex::encode(hasher.finalize());
    let file_name = format!("bg-{}.{}", &digest[..12], media.ext);
    let final_path = bg_dir.join(&file_name);

    if final_path.exists() {
        let _ = tokio::fs::remove_file(&final_path).await;
    }
    if let Err(e) = tokio::fs::rename(&tmp_path, &final_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(format!("Failed finalizing background file: {e}"));
    }

    let bg_dir_owned = bg_dir.to_path_buf();
    let keep_name = file_name.clone();
    let _ = tokio::task::spawn_blocking(move || cleanup_old_bg_files(&bg_dir_owned, &keep_name))
        .await;

    let meta = LiveBgMeta {
        file_name,
        mime: media.mime.to_string(),
        media_type: media.media_type.to_string(),
        size_bytes: total_bytes,
        updated_at_ms: now_millis(),
        animated: media.animated,
    };

    write_active_manifest(bg_dir, &meta)?;
    Ok(meta)
}

fn write_active_manifest(bg_dir: &Path, meta: &LiveBgMeta) -> Result<(), String> {
    let manifest_path = bg_dir.join(ACTIVE_MANIFEST_NAME);
    let tmp = bg_dir.join(format!("active-{}.json.part", uuid::Uuid::new_v4()));
    let json = serde_json::to_vec_pretty(meta)
        .map_err(|e| format!("Failed serializing live BG manifest: {e}"))?;
    std::fs::write(&tmp, &json).map_err(|e| format!("Failed writing live BG manifest: {e}"))?;
    if manifest_path.exists() {
        let _ = std::fs::remove_file(&manifest_path);
    }
    std::fs::rename(&tmp, &manifest_path)
        .map_err(|e| format!("Failed committing live BG manifest: {e}"))?;
    Ok(())
}

fn cleanup_old_bg_files(bg_dir: &Path, keep_file_name: &str) {
    let Ok(entries) = std::fs::read_dir(bg_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("bg-") && name != keep_file_name {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

pub fn read_active(bg_dir: &Path) -> Option<LiveBgMeta> {
    let manifest_path = bg_dir.join(ACTIVE_MANIFEST_NAME);
    let raw = std::fs::read(&manifest_path).ok()?;
    let meta: LiveBgMeta = serde_json::from_slice(&raw).ok()?;
    let file_path = resolve_bg_file(bg_dir, &meta.file_name)?;
    if file_path.is_file() {
        Some(meta)
    } else {
        None
    }
}

pub fn clear_active(bg_dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(bg_dir) else {
        return true;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("bg-") || name == ACTIVE_MANIFEST_NAME || name.ends_with(".part") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    true
}
