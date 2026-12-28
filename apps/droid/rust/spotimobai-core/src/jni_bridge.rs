#![cfg(target_os = "android")]

use crate::live_bg;
use crate::models::{ResolveError, ResolvedStream};
use crate::proxy::{
    fetch_image_data_url, BoxFuture, LocalContentOpener, LocalFileHandle, ProxyHandle, ProxyServer,
    StreamResolver,
};
use jni::objects::{GlobalRef, JClass, JObject, JString, JValue};
use jni::sys::{jboolean, jint, jstring, JNI_FALSE, JNI_TRUE};
use jni::{JNIEnv, JavaVM};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::os::unix::io::FromRawFd;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::runtime::Runtime;
use tokio::sync::oneshot;

const RESOLVE_TIMEOUT_SECS: u64 = 30;

type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<ResolvedStream, ResolveError>>>>>;

struct RunningCore {
    runtime: Runtime,
    handle: ProxyHandle,
    files_dir: PathBuf,
    pending: PendingMap,
}

static CORE_STATE: OnceLock<Mutex<Option<RunningCore>>> = OnceLock::new();

fn core_mutex() -> &'static Mutex<Option<RunningCore>> {
    CORE_STATE.get_or_init(|| Mutex::new(None))
}

struct AndroidStreamResolver {
    jvm: JavaVM,
    callback: GlobalRef,
    pending: PendingMap,
}

impl StreamResolver for AndroidStreamResolver {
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
            let invoke_res = (|| -> Result<(), String> {
                let mut env = self
                    .jvm
                    .attach_current_thread()
                    .map_err(|e| format!("JNI attach failed: {e}"))?;
                let j_req_id = env
                    .new_string(&request_id)
                    .map_err(|e| format!("JNI string error: {e}"))?;
                let j_params = env
                    .new_string(&params_json)
                    .map_err(|e| format!("JNI string error: {e}"))?;
                let res = env.call_method(
                    self.callback.as_obj(),
                    "requestResolveStream",
                    "(Ljava/lang/String;Ljava/lang/String;)V",
                    &[JValue::Object(&j_req_id), JValue::Object(&j_params)],
                );
                if env.exception_check().unwrap_or(false) {
                    let _ = env.exception_clear();
                    return Err("Java callback threw an exception".to_string());
                }
                res.map_err(|e| format!("JNI callback failed: {e}"))?;
                Ok(())
            })();

            if let Err(msg) = invoke_res {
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

struct AndroidContentOpener {
    jvm: JavaVM,
    callback: GlobalRef,
}

#[derive(Deserialize)]
struct OpenedFdPayload {
    fd: i32,
    size: Option<i64>,
    mime: Option<String>,
}

impl LocalContentOpener for AndroidContentOpener {
    fn open_content_uri(&self, uri: &str) -> BoxFuture<'_, Result<LocalFileHandle, String>> {
        let uri_owned = uri.to_string();
        Box::pin(async move {
            let mut env = self
                .jvm
                .attach_current_thread()
                .map_err(|e| format!("JNI attach failed: {e}"))?;
            let j_uri = env
                .new_string(&uri_owned)
                .map_err(|e| format!("JNI string error: {e}"))?;
            let call_res = env.call_method(
                self.callback.as_obj(),
                "openLocalContentFd",
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&j_uri)],
            );
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
                return Err("Java openLocalContentFd threw an exception".to_string());
            }
            let obj = call_res
                .map_err(|e| format!("JNI openLocalContentFd failed: {e}"))?
                .l()
                .map_err(|e| format!("Unexpected JNI return type: {e}"))?;
            if obj.is_null() {
                return Err("Could not open local content URI".to_string());
            }
            let j_str = JString::from(obj);
            let json_str: String = env
                .get_string(&j_str)
                .map_err(|e| format!("Failed reading JNI string: {e}"))?
                .into();
            let parsed: OpenedFdPayload = serde_json::from_str(&json_str)
                .map_err(|e| format!("Invalid FD JSON from Java: {e}"))?;
            if parsed.fd < 0 {
                return Err("Invalid file descriptor from ContentResolver".to_string());
            }
            // SAFETY: Java detached this POSIX FD exclusively for Rust ownership.
            let std_file = unsafe { std::fs::File::from_raw_fd(parsed.fd) };
            let file = tokio::fs::File::from_std(std_file);
            let size = parsed.size.and_then(|s| if s >= 0 { Some(s as u64) } else { None });
            Ok(LocalFileHandle {
                file,
                size,
                content_type: parsed.mime,
            })
        })
    }
}

fn jstring_to_string(env: &mut JNIEnv, value: JString) -> Option<String> {
    if value.is_null() {
        return None;
    }
    env.get_string(&value).ok().map(|s| s.into())
}

fn string_to_jstring(env: &mut JNIEnv, value: &str) -> jstring {
    match env.new_string(value) {
        Ok(s) => s.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "system" fn Java_com_spotibai_mobile_RustBridge_nativeStartServer(
    mut env: JNIEnv,
    _class: JClass,
    callback: JObject,
    cache_dir: JString,
    files_dir: JString,
) -> jint {
    android_logger::init_once(
        android_logger::Config::default()
            .with_max_level(log::LevelFilter::Info)
            .with_tag("SpotibaiRustCore"),
    );

    let Some(cache_path_str) = jstring_to_string(&mut env, cache_dir) else {
        return -1;
    };
    let Some(files_path_str) = jstring_to_string(&mut env, files_dir) else {
        return -1;
    };

    let Ok(jvm) = env.get_java_vm() else {
        return -1;
    };
    let Ok(callback_ref_resolver) = env.new_global_ref(&callback) else {
        return -1;
    };
    let Ok(callback_ref_opener) = env.new_global_ref(&callback) else {
        return -1;
    };
    let Ok(jvm_opener) = env.get_java_vm() else {
        return -1;
    };

    let mut guard = core_mutex().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.as_ref() {
        return existing.handle.port as jint;
    }

    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(3)
        .thread_name("spotibai-rust-rt")
        .enable_all()
        .build()
    else {
        return -1;
    };

    let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
    let resolver = Arc::new(AndroidStreamResolver {
        jvm,
        callback: callback_ref_resolver,
        pending: pending.clone(),
    });
    let opener = Arc::new(AndroidContentOpener {
        jvm: jvm_opener,
        callback: callback_ref_opener,
    });

    let files_dir_path = PathBuf::from(&files_path_str);
    let cache_dir_path = PathBuf::from(&cache_path_str);

    match runtime.block_on(ProxyServer::start(
        cache_dir_path,
        files_dir_path.clone(),
        resolver,
        opener,
    )) {
        Ok(handle) => {
            let port = handle.port as jint;
            log::info!("SpotiMobai Rust core started on 127.0.0.1:{port}");
            *guard = Some(RunningCore {
                runtime,
                handle,
                files_dir: files_dir_path,
                pending,
            });
            port
        }
        Err(e) => {
            log::error!("Failed to start SpotiMobai Rust core: {e}");
            -1
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_com_spotibai_mobile_RustBridge_nativeStopServer(
    _env: JNIEnv,
    _class: JClass,
) {
    let running = {
        let mut guard = core_mutex().lock().unwrap_or_else(|e| e.into_inner());
        guard.take()
    };
    if let Some(mut core) = running {
        core.handle.shutdown();
        core.runtime.shutdown_timeout(Duration::from_secs(2));
        log::info!("SpotiMobai Rust core stopped");
    }
}

#[no_mangle]
pub extern "system" fn Java_com_spotibai_mobile_RustBridge_nativeCompleteStreamResolve(
    mut env: JNIEnv,
    _class: JClass,
    request_id: JString,
    ok: jboolean,
    stream_json: JString,
    error_code: JString,
    error_message: JString,
) {
    let Some(req_id) = jstring_to_string(&mut env, request_id) else {
        return;
    };
    let outcome = if ok == JNI_TRUE {
        match jstring_to_string(&mut env, stream_json) {
            Some(raw_json) if !raw_json.trim().is_empty() => {
                match serde_json::from_str::<ResolvedStream>(&raw_json) {
                    Ok(stream) => Ok(stream),
                    Err(err) => {
                        log::error!(
                            "ResolvedStream JSON parse failed: {err}; payload={raw_json}"
                        );
                        Err(ResolveError::new(
                            "AUDIO_STREAM_RESOLVE_FAILED",
                            format!("Resolved stream JSON parse error: {err}"),
                        ))
                    }
                }
            }
            _ => Err(ResolveError::new(
                "AUDIO_STREAM_RESOLVE_FAILED",
                "Resolved stream JSON was empty",
            )),
        }
    } else {
        let code = jstring_to_string(&mut env, error_code)
            .unwrap_or_else(|| "AUDIO_STREAM_RESOLVE_FAILED".to_string());
        let message = jstring_to_string(&mut env, error_message)
            .unwrap_or_else(|| "Could not resolve direct audio stream.".to_string());
        Err(ResolveError::new(code, message))
    };

    let sender = {
        let guard = core_mutex().lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().and_then(|core| {
            core.pending
                .lock()
                .ok()
                .and_then(|mut map| map.remove(&req_id))
        })
    };

    if let Some(tx) = sender {
        let _ = tx.send(outcome);
    }
}

#[no_mangle]
pub extern "system" fn Java_com_spotibai_mobile_RustBridge_nativeImportLiveBgFd(
    mut env: JNIEnv,
    _class: JClass,
    fd: jint,
    _display_name: JString,
) -> jstring {
    if fd < 0 {
        return string_to_jstring(
            &mut env,
            &json!({ "ok": false, "error": "Invalid file descriptor" }).to_string(),
        );
    }

    // SAFETY: Take ownership of detached FD immediately so it is ALWAYS closed on drop.
    let file = unsafe { std::fs::File::from_raw_fd(fd) };

    let bg_dir_and_port = {
        let guard = core_mutex().lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .map(|c| (live_bg::live_bg_dir(&c.files_dir), c.handle.port))
    };

    let Some((bg_dir, port)) = bg_dir_and_port else {
        return string_to_jstring(
            &mut env,
            &json!({ "ok": false, "error": "Rust core server is not running" }).to_string(),
        );
    };

    let payload = match live_bg::import_from_reader(&bg_dir, file) {
        Ok(meta) => json!({
            "ok": true,
            "fileName": meta.file_name,
            "mime": meta.mime,
            "mediaType": meta.media_type,
            "sizeBytes": meta.size_bytes,
            "updatedAtMs": meta.updated_at_ms,
            "animated": meta.animated,
            "url": format!("http://127.0.0.1:{}/api/bg/live/{}", port, meta.file_name),
        }),
        Err(err) => json!({ "ok": false, "error": err }),
    };

    string_to_jstring(&mut env, &payload.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_spotibai_mobile_RustBridge_nativeGetLiveBgMeta(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let info = {
        let guard = core_mutex().lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .map(|c| (live_bg::live_bg_dir(&c.files_dir), c.handle.port))
    };

    let payload = match info {
        Some((bg_dir, port)) => match live_bg::read_active(&bg_dir) {
            Some(meta) => json!({
                "active": true,
                "fileName": meta.file_name,
                "mime": meta.mime,
                "mediaType": meta.media_type,
                "sizeBytes": meta.size_bytes,
                "updatedAtMs": meta.updated_at_ms,
                "animated": meta.animated,
                "url": format!("http://127.0.0.1:{}/api/bg/live/{}", port, meta.file_name),
            }),
            None => json!({ "active": false }),
        },
        None => json!({ "active": false }),
    };

    string_to_jstring(&mut env, &payload.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_spotibai_mobile_RustBridge_nativeClearLiveBg(
    _env: JNIEnv,
    _class: JClass,
) -> jboolean {
    let bg_dir = {
        let guard = core_mutex().lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|c| live_bg::live_bg_dir(&c.files_dir))
    };
    match bg_dir {
        Some(dir) if live_bg::clear_active(&dir) => JNI_TRUE,
        _ => JNI_FALSE,
    }
}

#[no_mangle]
pub extern "system" fn Java_com_spotibai_mobile_RustBridge_nativeFetchImageDataUrl(
    mut env: JNIEnv,
    _class: JClass,
    url: JString,
) -> jstring {
    let Some(url_str) = jstring_to_string(&mut env, url) else {
        return std::ptr::null_mut();
    };
    let result = {
        let guard = core_mutex().lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().and_then(|core| {
            let client = core.handle.state.client.clone();
            core.runtime
                .block_on(fetch_image_data_url(&client, &url_str))
        })
    };
    match result {
        Some(data_url) => string_to_jstring(&mut env, &data_url),
        None => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "system" fn Java_com_spotibai_mobile_RustBridge_nativeGetEngineMetrics(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let json_str = {
        let guard = core_mutex().lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_ref() {
            Some(core) => serde_json::to_string(&core.handle.state.metrics())
                .unwrap_or_else(|_| "{}".to_string()),
            None => json!({ "engine": "rust-spotimobai-core", "running": false }).to_string(),
        }
    };
    string_to_jstring(&mut env, &json_str)
}
