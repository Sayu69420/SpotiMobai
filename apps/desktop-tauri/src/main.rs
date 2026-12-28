#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use spotimobai_core::live_bg;
use spotimobai_core::offline;
use spotimobai_core::proxy::BoxFuture;
use spotimobai_core::{
    fetch_image_data_url as core_fetch_image_data_url, NoopContentOpener, ProxyHandle, ProxyServer,
    ResolveError, ResolvedStream, StreamResolver,
};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, LogicalSize, Manager, RunEvent, Size, State};
use tokio::sync::oneshot;
use walkdir::WalkDir;

const RESOLVE_TIMEOUT_SECS: u64 = 30;
const LOCAL_AUDIO_EXTS: &[&str] = &["mp3", "flac", "wav", "ogg"];

type PendingMap =
    Arc<Mutex<HashMap<String, oneshot::Sender<Result<ResolvedStream, ResolveError>>>>>;

struct TauriStreamResolver {
    app: AppHandle,
    pending: PendingMap,
}

impl StreamResolver for TauriStreamResolver {
    fn resolve(
        &self,
        params: HashMap<String, String>,
    ) -> BoxFuture<'_, Result<ResolvedStream, ResolveError>> {
        Box::pin(async move {
            let request_id = uuid::Uuid::new_v4().to_string();
            let (tx, rx) = oneshot::channel();
            {
                let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
                map.insert(request_id.clone(), tx);
            }

            let params_json = serde_json::to_string(&params).unwrap_or_else(|_| "{}".to_string());
            let req_js = serde_json::to_string(&request_id).unwrap_or_else(|_| "\"\"".to_string());
            let params_js =
                serde_json::to_string(&params_json).unwrap_or_else(|_| "\"{}\"".to_string());

            let eval_res = if let Some(win) = self.app.get_webview_window("main") {
                win.eval(&format!(
                    "if (typeof window.__reZeroResolveStream === 'function') {{ window.__reZeroResolveStream({req_js}, {params_js}); }}"
                ))
                .map_err(|e| format!("WebView eval failed: {e}"))
            } else {
                Err("Main WebView window unavailable".to_string())
            };

            if let Err(msg) = eval_res {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&request_id);
                }
                return Err(ResolveError::new("AUDIO_STREAM_RESOLVE_FAILED", msg));
            }

            match tokio::time::timeout(Duration::from_secs(RESOLVE_TIMEOUT_SECS), rx).await {
                Ok(Ok(outcome)) => outcome,
                Ok(Err(_)) => Err(ResolveError::new(
                    "AUDIO_STREAM_RESOLVE_FAILED",
                    "Audio stream resolution cancelled",
                )),
                Err(_) => {
                    if let Ok(mut map) = self.pending.lock() {
                        map.remove(&request_id);
                    }
                    Err(ResolveError::new(
                        "AUDIO_STREAM_RESOLVE_FAILED",
                        "Audio stream resolution timed out",
                    ))
                }
            }
        })
    }
}

struct AppCoreState {
    port: u16,
    files_dir: PathBuf,
    handle: Mutex<Option<ProxyHandle>>,
    client: reqwest::Client,
    pending: PendingMap,
    mini_mode: Mutex<bool>,
    normal_size: Mutex<(u32, u32)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    host: String,
    port: u16,
    base_url: String,
    token: String,
}

#[tauri::command]
fn get_runtime_info(state: State<'_, AppCoreState>) -> RuntimeInfo {
    RuntimeInfo {
        host: "127.0.0.1".to_string(),
        port: state.port,
        base_url: format!("http://127.0.0.1:{}", state.port),
        token: String::new(),
    }
}

#[tauri::command]
fn resolve_stream_result(
    state: State<'_, AppCoreState>,
    request_id: String,
    ok: bool,
    stream: Option<serde_json::Value>,
    error_code: Option<String>,
    error_message: Option<String>,
) {
    let outcome = if ok {
        match stream {
            Some(val) => match serde_json::from_value::<ResolvedStream>(val) {
                Ok(parsed) => Ok(parsed),
                Err(err) => Err(ResolveError::new(
                    "AUDIO_STREAM_RESOLVE_FAILED",
                    format!("Resolved stream JSON parse error: {err}"),
                )),
            },
            None => Err(ResolveError::new(
                "AUDIO_STREAM_RESOLVE_FAILED",
                "Resolved stream payload was empty",
            )),
        }
    } else {
        Err(ResolveError::new(
            error_code.unwrap_or_else(|| "AUDIO_STREAM_RESOLVE_FAILED".to_string()),
            error_message.unwrap_or_else(|| "Could not resolve direct audio stream.".to_string()),
        ))
    };

    let sender = state
        .pending
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&request_id));
    if let Some(tx) = sender {
        let _ = tx.send(outcome);
    }
}

#[tauri::command]
async fn pick_live_background(state: State<'_, AppCoreState>) -> Result<serde_json::Value, String> {
    let bg_dir = live_bg::live_bg_dir(&state.files_dir);
    let port = state.port;

    let picked = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Choose Live or Custom Background")
            .add_filter(
                "Live & Custom Backgrounds",
                &["mp4", "m4v", "webm", "gif", "webp", "png", "jpg", "jpeg"],
            )
            .add_filter("Live Videos", &["mp4", "m4v", "webm"])
            .add_filter("Images & Animated GIFs", &["gif", "webp", "png", "jpg", "jpeg"])
            .pick_file()
    })
    .await
    .map_err(|e| format!("File dialog task failed: {e}"))?;

    let Some(path) = picked else {
        return Ok(json!({ "ok": false, "canceled": true }));
    };

    let res = tokio::task::spawn_blocking(move || {
        let file = std::fs::File::open(&path)
            .map_err(|e| format!("Could not open selected file: {e}"))?;
        live_bg::import_from_reader(&bg_dir, file)
    })
    .await
    .map_err(|e| format!("Import task failed: {e}"))?;

    match res {
        Ok(meta) => Ok(json!({
            "ok": true,
            "fileName": meta.file_name,
            "mime": meta.mime,
            "mediaType": meta.media_type,
            "sizeBytes": meta.size_bytes,
            "updatedAtMs": meta.updated_at_ms,
            "animated": meta.animated,
            "url": format!("http://127.0.0.1:{}/api/bg/live/{}", port, meta.file_name),
        })),
        Err(err) => Ok(json!({ "ok": false, "error": err })),
    }
}

#[tauri::command]
fn get_live_background(state: State<'_, AppCoreState>) -> serde_json::Value {
    let bg_dir = live_bg::live_bg_dir(&state.files_dir);
    match live_bg::read_active(&bg_dir) {
        Some(meta) => json!({
            "active": true,
            "fileName": meta.file_name,
            "mime": meta.mime,
            "mediaType": meta.media_type,
            "sizeBytes": meta.size_bytes,
            "updatedAtMs": meta.updated_at_ms,
            "animated": meta.animated,
            "url": format!("http://127.0.0.1:{}/api/bg/live/{}", state.port, meta.file_name),
        }),
        None => json!({ "active": false }),
    }
}

#[tauri::command]
fn clear_live_background(state: State<'_, AppCoreState>) -> bool {
    let bg_dir = live_bg::live_bg_dir(&state.files_dir);
    live_bg::clear_active(&bg_dir)
}

#[tauri::command]
async fn fetch_image_data_url(
    state: State<'_, AppCoreState>,
    url: String,
) -> Result<Option<String>, String> {
    Ok(core_fetch_image_data_url(&state.client, &url).await)
}

#[tauri::command]
fn get_engine_metrics(state: State<'_, AppCoreState>) -> serde_json::Value {
    let guard = state.handle.lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_ref() {
        Some(handle) => serde_json::to_value(handle.state.metrics()).unwrap_or_else(|_| json!({})),
        None => json!({ "engine": "rust-spotimobai-core", "running": false }),
    }
}

#[tauri::command]
async fn pick_music_folder() -> Result<Option<String>, String> {
    let picked = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Select Local Music Folder")
            .pick_folder()
    })
    .await
    .map_err(|e| format!("Folder picker failed: {e}"))?;
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
fn get_default_music_dir(app: AppHandle) -> String {
    app.path()
        .audio_dir()
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
        .or_else(|| {
            std::env::var("USERPROFILE")
                .ok()
                .map(|home| format!("{home}\\Music"))
        })
        .unwrap_or_default()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScannedLocalAudioFile {
    id: String,
    filename: String,
    relative_path: String,
    title: String,
    artist: String,
    album: Option<String>,
    duration_ms: u64,
    format: String,
    size_bytes: u64,
    artwork_url: Option<String>,
}

#[tauri::command]
async fn scan_local_audio(
    app: AppHandle,
    dir_path: Option<String>,
) -> Result<serde_json::Value, String> {
    let target_dir = dir_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| get_default_music_dir(app));

    if target_dir.is_empty() {
        return Ok(json!({ "files": [], "musicDir": "" }));
    }

    let dir_clone = target_dir.clone();
    let files = tokio::task::spawn_blocking(move || {
        let mut out: Vec<ScannedLocalAudioFile> = Vec::new();
        let root = PathBuf::from(&dir_clone);
        if !root.is_dir() {
            return out;
        }
        for entry in WalkDir::new(&root).max_depth(6).into_iter().flatten() {
            if out.len() >= 2000 {
                break;
            }
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            let ext_lower = ext.to_ascii_lowercase();
            if !LOCAL_AUDIO_EXTS.contains(&ext_lower.as_str()) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() == 0 {
                continue;
            }
            let Ok(file_url) = url::Url::from_file_path(path) else {
                continue;
            };
            let filename = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Unknown")
                .to_string();
            let stem = path
                .file_stem()
                .and_then(|n| n.to_str())
                .unwrap_or(&filename)
                .trim();

            let (artist, title) = match stem.split_once(" - ") {
                Some((a, t)) if !a.trim().is_empty() && !t.trim().is_empty() => {
                    (a.trim().to_string(), t.trim().to_string())
                }
                _ => ("Local Audio".to_string(), stem.to_string()),
            };

            let mut hasher = Sha256::new();
            hasher.update(file_url.as_str().as_bytes());
            let id = format!("local:{}", &hex::encode(hasher.finalize())[..16]);

            out.push(ScannedLocalAudioFile {
                id,
                filename,
                relative_path: file_url.to_string(),
                title,
                artist,
                album: None,
                duration_ms: 0,
                format: ext_lower,
                size_bytes: meta.len(),
                artwork_url: None,
            });
        }
        out
    })
    .await
    .map_err(|e| format!("Local scan failed: {e}"))?;

    Ok(json!({ "files": files, "musicDir": target_dir }))
}

#[tauri::command]
fn open_external(url: String) -> bool {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .is_ok()
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

#[tauri::command]
fn open_offline_folder(state: State<'_, AppCoreState>) -> bool {
    let dir = offline::offline_dir(&state.files_dir);
    let _ = std::fs::create_dir_all(&dir);
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .spawn()
            .is_ok()
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let is_max = win.is_maximized().unwrap_or(false);
        if is_max {
            let _ = win.unmaximize();
            return false;
        } else {
            let _ = win.maximize();
            return true;
        }
    }
    false
}

#[tauri::command]
fn window_is_maximized(app: AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false)
}

#[tauri::command]
fn window_close(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.close();
    }
}

#[tauri::command]
fn window_start_dragging(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.start_dragging();
    }
}

#[tauri::command]
fn window_set_mini_mode(
    app: AppHandle,
    state: State<'_, AppCoreState>,
    enabled: bool,
) -> bool {
    let Some(win) = app.get_webview_window("main") else {
        return false;
    };
    let mut mini = state.mini_mode.lock().unwrap_or_else(|e| e.into_inner());
    if *mini == enabled {
        return *mini;
    }
    if enabled {
        if let Ok(sz) = win.inner_size() {
            if let Ok(mut norm) = state.normal_size.lock() {
                *norm = (sz.width.max(960), sz.height.max(640));
            }
        }
        let _ = win.unmaximize();
        let _ = win.set_min_size(Some(Size::Logical(LogicalSize::new(340.0, 128.0))));
        let _ = win.set_size(Size::Logical(LogicalSize::new(380.0, 144.0)));
        let _ = win.set_always_on_top(true);
        *mini = true;
    } else {
        let _ = win.set_always_on_top(false);
        let _ = win.set_min_size(Some(Size::Logical(LogicalSize::new(960.0, 640.0))));
        let (w, h) = state
            .normal_size
            .lock()
            .map(|g| *g)
            .unwrap_or((1280, 820));
        let _ = win.set_size(Size::Logical(LogicalSize::new(w as f64, h as f64)));
        *mini = false;
    }
    *mini
}

fn resolve_data_dirs(app: &AppHandle) -> (PathBuf, PathBuf) {
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let portable_data = exe_dir.join("data");
            let force_portable = std::env::var("SPOTIBAI_PORTABLE").ok().as_deref() == Some("1");
            if force_portable || portable_data.is_dir() {
                let cache_dir = portable_data.join("cache");
                return (portable_data, cache_dir);
            }
        }
    }
    let files_dir = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("spotibai-rust-desktop"));
    let cache_dir = files_dir.join("cache");
    (files_dir, cache_dir)
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let app_handle = app.handle().clone();
            let (files_dir, cache_dir) = resolve_data_dirs(&app_handle);
            let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
            let resolver = Arc::new(TauriStreamResolver {
                app: app_handle.clone(),
                pending: pending.clone(),
            });

            let handle = tauri::async_runtime::block_on(ProxyServer::start(
                cache_dir,
                files_dir.clone(),
                resolver,
                Arc::new(NoopContentOpener),
            ))
            .expect("Failed to start SpotiMobai Rust core proxy server");

            let port = handle.port;
            let client = handle.state.client.clone();

            app.manage(AppCoreState {
                port,
                files_dir,
                handle: Mutex::new(Some(handle)),
                client,
                pending,
                mini_mode: Mutex::new(false),
                normal_size: Mutex::new((1280, 820)),
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_info,
            resolve_stream_result,
            pick_live_background,
            get_live_background,
            clear_live_background,
            fetch_image_data_url,
            get_engine_metrics,
            pick_music_folder,
            get_default_music_dir,
            scan_local_audio,
            open_external,
            open_offline_folder,
            window_minimize,
            window_toggle_maximize,
            window_is_maximized,
            window_close,
            window_start_dragging,
            window_set_mini_mode,
        ])
        .build(tauri::generate_context!())
        .expect("error while building SpotiMobai Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<AppCoreState>() {
                if let Ok(mut guard) = state.handle.lock() {
                    if let Some(mut handle) = guard.take() {
                        handle.shutdown();
                    }
                }
            }
        }
    });
}
