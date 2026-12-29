use std::fs;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::Path;
use base64::Engine as _;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use spotibai_core::{DesktopPreferences, EngineStartupStatus};
use spotibai_platform_win::AppPaths;
use crate::image_baker::{
    bake_background_webp, baked_bg_filename, detect_background_media_magic,
    extract_palette_from_bytes, import_background_bytes, inspect_gif_and_extract_frame0,
    DetectedBackgroundMedia,
};
use crate::state::AppState;

const MAX_STATIC_BG_BYTES: u64 = 15 * 1024 * 1024;
const MAX_GIF_BG_BYTES: u64 = 25 * 1024 * 1024;
const MAX_MP4_BG_BYTES: u64 = 80 * 1024 * 1024;
const MAX_POSTER_DATA_BYTES: usize = 6 * 1024 * 1024;

pub fn poster_filename_for(base_file_name: &str) -> String {
    let stem = Path::new(base_file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(base_file_name);
    format!("{stem}-poster.webp")
}

fn cleanup_old_backgrounds(dir: &Path, keep: &[&str]) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with("bg-") && !keep.iter().any(|k| *k == name) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn resolve_bake_source_name(dir: &Path, base_file_name: &str) -> Option<String> {
    let lower = base_file_name.to_ascii_lowercase();
    if lower.ends_with(".mp4") || lower.ends_with(".m4v") || lower.ends_with(".gif") {
        let poster = poster_filename_for(base_file_name);
        if AppPaths::ensure_safe_child(dir, &poster)?.is_file() {
            return Some(poster);
        }
        return None;
    }
    Some(base_file_name.to_string())
}

#[tauri::command]
pub async fn prefs_get(state: State<'_, AppState>) -> Result<DesktopPreferences, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.prefs.get_merged())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn prefs_set(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: serde_json::Value,
) -> Result<DesktopPreferences, String> {
    let st = state.inner().clone();
    let patch_clone = patch.clone();
    let next = tokio::task::spawn_blocking(move || {
        let next = st.prefs.patch(patch_clone);
        st.audio
            .set_crossfade(next.crossfade_enabled, next.crossfade_duration_sec as f32);
        st.audio
            .set_loudness_config(next.loudness_normalization, next.loudness_mode);
        st.audio.set_speed_fx(next.speed_fx.clone());
        st.audio
            .set_pause_on_device_change(next.pause_on_device_change);
        st.audio.set_autoplay(next.autoplay_enabled);
        st.sources
            .media_cache
            .set_max_cache_gb(next.max_cache_size_gb);
        next
    })
    .await
    .map_err(|e| e.to_string())?;

    if patch.get("efficiencyMode").is_some() || patch.get("performanceMode").is_some() {
        state.recompute_efficiency(&app, next.efficiency_mode);
    }

    if patch.get("theme").is_some() || patch.get("performanceMode").is_some() {
        let use_glass = next.theme.is_glass()
            && !next.performance_mode
            && !state.efficiency_state.read().active;
        state.apply_material_now(&app, next.theme, use_glass);
    }

    if patch.get("hotkeys").is_some() || patch.get("globalMediaKeysEnabled").is_some() {
        let hk = state.hotkeys.clone();
        let cfg = next.hotkeys.clone();
        let enabled = next.global_media_keys_enabled;
        let _ = tokio::task::spawn_blocking(move || {
            let _ = hk.register(&cfg, enabled);
        })
        .await;
    }

    if patch.get("discordRpcEnabled").is_some()
        || patch.get("discordRpcActivityType").is_some()
        || patch.get("discordRpcShowTimestamps").is_some()
        || patch.get("discordRpcHideWhenPaused").is_some()
        || patch.get("discordRpcShowSourceButton").is_some()
        || patch.get("discordRpcClientId").is_some()
    {
        state
            .discord_rpc
            .update_config(spotibai_platform_win::DiscordRpcConfig::from_prefs(&next));
    }

    state.cloud_sync.notify_local_change("preferences");
    Ok(next)
}

#[tauri::command]
pub async fn backgrounds_pick_and_import(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .add_filter(
                "Background Media (Images, GIF, MP4)",
                &["png", "jpg", "jpeg", "webp", "bmp", "gif", "mp4"],
            )
            .blocking_pick_file();
        let Some(file_path) = picked else {
            return serde_json::json!({ "ok": false, "canceled": true });
        };
        let Ok(path) = file_path.into_path() else {
            return serde_json::json!({ "ok": false, "error": "Invalid file path" });
        };

        let file_len = match fs::metadata(&path) {
            Ok(m) => m.len(),
            Err(e) => return serde_json::json!({ "ok": false, "error": e.to_string() }),
        };
        if file_len == 0 {
            return serde_json::json!({ "ok": false, "error": "Selected file is empty." });
        }
        if file_len > MAX_MP4_BG_BYTES {
            return serde_json::json!({
                "ok": false,
                "error": "File is too large (max 80 MB for MP4, 25 MB for GIF, 15 MB for images)."
            });
        }

        let mut header = [0u8; 32];
        let header_len = match fs::File::open(&path).and_then(|mut f| f.read(&mut header)) {
            Ok(n) => n,
            Err(e) => return serde_json::json!({ "ok": false, "error": e.to_string() }),
        };
        let Some(detected) = detect_background_media_magic(&header[..header_len]) else {
            return serde_json::json!({
                "ok": false,
                "error": "Unsupported or invalid background media file. Use PNG, JPEG, WebP, BMP, GIF, or H.264 MP4."
            });
        };

        let pid = st.db.active_profile_id();
        let Some(dir) = st.paths.profile_backgrounds_dir(&pid) else {
            return serde_json::json!({ "ok": false, "error": "Invalid profile directory" });
        };
        let _ = fs::create_dir_all(&dir);
        let ts = chrono::Utc::now().timestamp_millis();

        match detected {
            DetectedBackgroundMedia::Mp4 => {
                if file_len > MAX_MP4_BG_BYTES {
                    return serde_json::json!({ "ok": false, "error": "MP4 exceeds 80 MB limit." });
                }
                let fname = format!("bg-{ts}.mp4");
                let dst = dir.join(&fname);
                let tmp = dir.join(format!("bg-{ts}.mp4.tmp"));
                let copy_res = (|| -> Result<(), std::io::Error> {
                    let src_file = fs::File::open(&path)?;
                    let dst_file = fs::File::create(&tmp)?;
                    let mut reader = BufReader::with_capacity(64 * 1024, src_file);
                    let mut writer = BufWriter::with_capacity(64 * 1024, dst_file);
                    std::io::copy(&mut reader, &mut writer)?;
                    writer.flush()?;
                    Ok(())
                })();
                if let Err(e) = copy_res {
                    let _ = fs::remove_file(&tmp);
                    return serde_json::json!({ "ok": false, "error": e.to_string() });
                }
                if let Err(e) = fs::rename(&tmp, &dst) {
                    let _ = fs::remove_file(&tmp);
                    return serde_json::json!({ "ok": false, "error": e.to_string() });
                }
                cleanup_old_backgrounds(&dir, &[&fname]);
                let media_url = format!("http://spotibai.localhost/background/{pid}/{fname}");
                serde_json::json!({
                    "ok": true,
                    "fileName": fname,
                    "mediaKind": "video",
                    "dataUrl": media_url,
                    "mediaUrl": media_url,
                    "posterFileName": serde_json::Value::Null,
                    "posterUrl": serde_json::Value::Null,
                    "bakedPosterUrl": serde_json::Value::Null,
                    "extractedPalette": serde_json::Value::Null,
                })
            }
            DetectedBackgroundMedia::Gif => {
                if file_len > MAX_GIF_BG_BYTES {
                    return serde_json::json!({ "ok": false, "error": "GIF exceeds 25 MB limit." });
                }
                let raw = match fs::read(&path) {
                    Ok(b) => b,
                    Err(e) => return serde_json::json!({ "ok": false, "error": e.to_string() }),
                };
                let (is_animated, poster_webp, width, height) = match inspect_gif_and_extract_frame0(&raw) {
                    Ok(v) => v,
                    Err(e) => return serde_json::json!({ "ok": false, "error": e }),
                };
                if !is_animated {
                    let fname = format!("bg-{ts}.webp");
                    let dst = dir.join(&fname);
                    if let Err(e) = fs::write(&dst, &poster_webp) {
                        return serde_json::json!({ "ok": false, "error": e.to_string() });
                    }
                    cleanup_old_backgrounds(&dir, &[&fname]);
                    let url = format!("http://spotibai.localhost/background/{pid}/{fname}");
                    return serde_json::json!({
                        "ok": true,
                        "fileName": fname,
                        "mediaKind": "image",
                        "dataUrl": url,
                        "mediaUrl": url,
                        "posterFileName": serde_json::Value::Null,
                        "width": width,
                        "height": height,
                    });
                }

                let cur_prefs = st.prefs.get_merged();
                let dark = cur_prefs.theme.is_dark();
                let fname = format!("bg-{ts}.gif");
                let poster_name = poster_filename_for(&fname);
                let baked_name = baked_bg_filename(
                    &poster_name,
                    cur_prefs.custom_background.blur_px,
                    cur_prefs.custom_background.dim_percent,
                    dark,
                );
                if let Err(e) = fs::write(dir.join(&fname), &raw) {
                    return serde_json::json!({ "ok": false, "error": e.to_string() });
                }
                if let Err(e) = fs::write(dir.join(&poster_name), &poster_webp) {
                    return serde_json::json!({ "ok": false, "error": e.to_string() });
                }
                let baked_bytes = bake_background_webp(
                    &poster_webp,
                    cur_prefs.custom_background.blur_px as f32,
                    cur_prefs.custom_background.dim_percent as f32,
                    dark,
                )
                .ok();
                let mut keep: Vec<&str> = vec![&fname, &poster_name];
                let baked_url = if let Some(b) = baked_bytes {
                    if fs::write(dir.join(&baked_name), &b).is_ok() {
                        keep.push(&baked_name);
                        Some(format!("http://spotibai.localhost/background/{pid}/{baked_name}"))
                    } else {
                        None
                    }
                } else {
                    None
                };
                cleanup_old_backgrounds(&dir, &keep);
                let palette = extract_palette_from_bytes(&poster_webp, Some(dark)).ok();
                let media_url = format!("http://spotibai.localhost/background/{pid}/{fname}");
                let poster_url = format!("http://spotibai.localhost/background/{pid}/{poster_name}");
                serde_json::json!({
                    "ok": true,
                    "fileName": fname,
                    "mediaKind": "gif",
                    "dataUrl": media_url,
                    "mediaUrl": media_url,
                    "posterFileName": poster_name,
                    "posterUrl": poster_url,
                    "bakedPosterUrl": baked_url,
                    "width": width,
                    "height": height,
                    "extractedPalette": palette,
                })
            }
            DetectedBackgroundMedia::StaticImage(_) => {
                if file_len > MAX_STATIC_BG_BYTES {
                    return serde_json::json!({ "ok": false, "error": "Image exceeds 15 MB limit." });
                }
                let raw = match fs::read(&path) {
                    Ok(b) => b,
                    Err(e) => return serde_json::json!({ "ok": false, "error": e.to_string() }),
                };
                let (bytes, ext, width, height) = match import_background_bytes(&raw) {
                    Ok(v) => v,
                    Err(e) => return serde_json::json!({ "ok": false, "error": e }),
                };
                let fname = format!("bg-{ts}.{ext}");
                let dst = dir.join(&fname);
                if let Err(e) = fs::write(&dst, &bytes) {
                    return serde_json::json!({ "ok": false, "error": e.to_string() });
                }
                cleanup_old_backgrounds(&dir, &[&fname]);
                let url = format!("http://spotibai.localhost/background/{pid}/{fname}");
                serde_json::json!({
                    "ok": true,
                    "fileName": fname,
                    "mediaKind": "image",
                    "dataUrl": url,
                    "mediaUrl": url,
                    "posterFileName": serde_json::Value::Null,
                    "width": width,
                    "height": height,
                })
            }
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backgrounds_save_poster_and_palette(
    state: State<'_, AppState>,
    base_file_name: String,
    poster_data_url: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pid = st.db.active_profile_id();
        let Some(dir) = st.paths.profile_backgrounds_dir(&pid) else {
            return serde_json::json!({ "ok": false, "error": "Invalid profile directory" });
        };
        if AppPaths::ensure_safe_child(&dir, &base_file_name).is_none() {
            return serde_json::json!({ "ok": false, "error": "Invalid background file name" });
        }
        let Some((_, b64)) = poster_data_url.split_once(";base64,") else {
            return serde_json::json!({ "ok": false, "error": "Invalid poster data URL" });
        };
        if b64.len() > MAX_POSTER_DATA_BYTES * 2 {
            return serde_json::json!({ "ok": false, "error": "Poster snapshot too large" });
        }
        let raw = match base64::engine::general_purpose::STANDARD.decode(b64) {
            Ok(b) if b.len() <= MAX_POSTER_DATA_BYTES => b,
            _ => return serde_json::json!({ "ok": false, "error": "Invalid or oversized poster snapshot" }),
        };
        let (poster_webp, _, _, _) = match import_background_bytes(&raw) {
            Ok(v) => v,
            Err(e) => return serde_json::json!({ "ok": false, "error": e }),
        };
        let poster_name = poster_filename_for(&base_file_name);
        if let Err(e) = fs::write(dir.join(&poster_name), &poster_webp) {
            return serde_json::json!({ "ok": false, "error": e.to_string() });
        }
        let baked_name = baked_bg_filename(&poster_name, blur_px, dim_percent, dark);
        let baked_url = bake_background_webp(&poster_webp, blur_px as f32, dim_percent as f32, dark)
            .ok()
            .and_then(|bytes| {
                fs::write(dir.join(&baked_name), bytes).ok()?;
                Some(format!("http://spotibai.localhost/background/{pid}/{baked_name}"))
            });
        let palette = extract_palette_from_bytes(&poster_webp, Some(dark)).ok();
        let poster_url = format!("http://spotibai.localhost/background/{pid}/{poster_name}");
        serde_json::json!({
            "ok": true,
            "posterFileName": poster_name,
            "posterUrl": poster_url,
            "bakedPosterUrl": baked_url,
            "extractedPalette": palette,
        })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backgrounds_read_data_url(
    state: State<'_, AppState>,
    file_name: String,
) -> Result<Option<String>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pid = st.db.active_profile_id();
        let dir = st.paths.profile_backgrounds_dir(&pid)?;
        let full = AppPaths::ensure_safe_child(&dir, &file_name)?;
        if full.exists() {
            Some(format!("http://spotibai.localhost/background/{pid}/{file_name}"))
        } else {
            None
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backgrounds_save_baked(
    state: State<'_, AppState>,
    base_file_name: String,
    data_url: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pid = st.db.active_profile_id();
        let Some(dir) = st.paths.profile_backgrounds_dir(&pid) else {
            return serde_json::json!({ "ok": false, "fileName": serde_json::Value::Null });
        };
        let baked_name = baked_bg_filename(&base_file_name, blur_px, dim_percent, dark);
        let dst = dir.join(&baked_name);

        let written = if let Some((_, b64)) = data_url.split_once(";base64,") {
            base64::engine::general_purpose::STANDARD
                .decode(b64)
                .ok()
                .and_then(|bytes| fs::write(&dst, bytes).ok())
                .is_some()
        } else if let Some(src) = AppPaths::ensure_safe_child(&dir, &base_file_name) {
            fs::read(src)
                .ok()
                .and_then(|raw| bake_background_webp(&raw, blur_px as f32, dim_percent as f32, dark).ok())
                .and_then(|bytes| fs::write(&dst, bytes).ok())
                .is_some()
        } else {
            false
        };
        if written {
            serde_json::json!({ "ok": true, "fileName": baked_name })
        } else {
            serde_json::json!({ "ok": false, "fileName": serde_json::Value::Null })
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backgrounds_read_baked_data_url(
    state: State<'_, AppState>,
    base_file_name: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> Result<Option<String>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pid = st.db.active_profile_id();
        let dir = st.paths.profile_backgrounds_dir(&pid)?;
        let source_name = resolve_bake_source_name(&dir, &base_file_name)?;
        let baked_name = baked_bg_filename(&source_name, blur_px, dim_percent, dark);
        let dst = dir.join(&baked_name);
        if !dst.exists() {
            let src = AppPaths::ensure_safe_child(&dir, &source_name)?;
            let raw = fs::read(src).ok()?;
            let bytes = bake_background_webp(&raw, blur_px as f32, dim_percent as f32, dark).ok()?;
            let _ = fs::write(&dst, bytes);
        }
        Some(format!("http://spotibai.localhost/background/{pid}/{baked_name}"))
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backgrounds_bake_native(
    state: State<'_, AppState>,
    base_file_name: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> Result<Option<String>, String> {
    backgrounds_read_baked_data_url(state, base_file_name, blur_px, dim_percent, dark).await
}

#[tauri::command]
pub async fn backgrounds_clear(state: State<'_, AppState>) -> Result<bool, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pid = st.db.active_profile_id();
        if let Some(dir) = st.paths.profile_backgrounds_dir(&pid) {
            if let Ok(rd) = fs::read_dir(dir) {
                for e in rd.flatten() {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        true
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backend_get_status(state: State<'_, AppState>) -> Result<EngineStartupStatus, String> {
    Ok(state.engine_status.read().clone())
}

#[tauri::command]
pub async fn backend_restart(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<EngineStartupStatus, String> {
    let status = EngineStartupStatus {
        audio_engine: Some(state.sources.engine_status()),
        ..state.engine_status.read().clone()
    };
    state.set_engine_status(&app, status.clone());
    Ok(status)
}

#[tauri::command]
pub async fn backend_get_logs(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    Ok(state.sources.diagnostics.recent_lines(200))
}
