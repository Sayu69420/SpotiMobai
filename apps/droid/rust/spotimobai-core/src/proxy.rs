use crate::hls::{self, DEFAULT_MAX_HLS_CACHE_BYTES};
use crate::live_bg;
use crate::models::{
    now_millis, parse_byte_range, EngineMetrics, FetchProxyRequest, FetchProxyResponse,
    LiveBgMeta, ResolveError, ResolvedStream, DEFAULT_USER_AGENT, EXPOSE_HEADERS,
};
use crate::offline::{
    self, OfflineTrackInput, OfflineTrackRecord, OfflineTrackResponse, MAX_OFFLINE_SONG_BYTES,
};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, post};
use axum::{Json, Router};
use base64::Engine as _;
use futures_util::TryStreamExt;
use reqwest::Client;
use serde_json::json;
use std::collections::HashMap;
use std::future::Future;
use std::io::SeekFrom;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio_util::io::ReaderStream;

const STREAM_TTL_MS: u64 = 15 * 60 * 1000;
const MIN_STREAM_TTL_MS: u64 = 30_000;
const MAX_FETCH_BODY_BYTES: usize = 24 * 1024 * 1024;
const MAX_IMAGE_DATA_URL_BYTES: usize = 6 * 1024 * 1024;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Callback interface to resolve upstream stream URLs on demand (implemented via JNI on Android).
pub trait StreamResolver: Send + Sync + 'static {
    fn resolve(
        &self,
        params: HashMap<String, String>,
    ) -> BoxFuture<'_, Result<ResolvedStream, ResolveError>>;
}

pub struct LocalFileHandle {
    pub file: tokio::fs::File,
    pub size: Option<u64>,
    pub content_type: Option<String>,
}

/// Callback interface to open Android SAF `content://` URIs via detached POSIX FDs.
pub trait LocalContentOpener: Send + Sync + 'static {
    fn open_content_uri(&self, uri: &str) -> BoxFuture<'_, Result<LocalFileHandle, String>>;
}

pub struct NoopContentOpener;

impl LocalContentOpener for NoopContentOpener {
    fn open_content_uri(&self, _uri: &str) -> BoxFuture<'_, Result<LocalFileHandle, String>> {
        Box::pin(async { Err("Android ContentResolver unavailable on this platform".to_string()) })
    }
}

#[derive(Clone)]
struct CachedStream {
    stream: ResolvedStream,
    expires_at_ms: u64,
}

pub struct ProxyState {
    pub port: u16,
    pub cache_dir: PathBuf,
    pub bg_dir: PathBuf,
    pub offline_dir: PathBuf,
    pub client: Client,
    pub resolver: Arc<dyn StreamResolver>,
    pub content_opener: Arc<dyn LocalContentOpener>,
    stream_cache: RwLock<HashMap<String, CachedStream>>,
    hls_cache: RwLock<HashMap<String, PathBuf>>,
    offline_index_lock: std::sync::Mutex<()>,
    started_at: Instant,
    active_streams: AtomicU64,
    total_bytes_proxied: AtomicU64,
}

impl ProxyState {
    pub fn metrics(&self) -> EngineMetrics {
        let stream_cache_entries = self.stream_cache.read().map(|m| m.len()).unwrap_or(0);
        let (hls_cache_entries, hls_cache_bytes) = hls::measure_hls_cache(&self.cache_dir);
        let active_bg = live_bg::read_active(&self.bg_dir);
        let (offline_tracks_count, offline_bytes) =
            offline::measure_offline_storage(&self.offline_dir);
        EngineMetrics {
            engine: "rust-spotimobai-core".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            port: self.port,
            uptime_ms: self.started_at.elapsed().as_millis() as u64,
            active_streams: self.active_streams.load(Ordering::Relaxed),
            stream_cache_entries,
            hls_cache_bytes,
            hls_cache_entries,
            live_bg_file_name: active_bg.as_ref().map(|b| b.file_name.clone()),
            live_bg_bytes: active_bg.as_ref().map(|b| b.size_bytes).unwrap_or(0),
            offline_tracks_count,
            offline_bytes,
            total_bytes_proxied: self.total_bytes_proxied.load(Ordering::Relaxed),
        }
    }
}

pub struct ProxyHandle {
    pub port: u16,
    pub state: Arc<ProxyState>,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl ProxyHandle {
    pub fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

pub struct ProxyServer;

impl ProxyServer {
    pub async fn start(
        cache_dir: PathBuf,
        files_dir: PathBuf,
        resolver: Arc<dyn StreamResolver>,
        content_opener: Arc<dyn LocalContentOpener>,
    ) -> Result<ProxyHandle, std::io::Error> {
        let bg_dir = live_bg::live_bg_dir(&files_dir);
        let offline_dir = offline::offline_dir(&files_dir);
        tokio::fs::create_dir_all(&cache_dir).await?;
        tokio::fs::create_dir_all(&bg_dir).await?;
        tokio::fs::create_dir_all(&offline_dir).await?;

        let client = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::limited(10))
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?;
        let port = listener.local_addr()?.port();

        let state = Arc::new(ProxyState {
            port,
            cache_dir,
            bg_dir,
            offline_dir,
            client,
            resolver,
            content_opener,
            stream_cache: RwLock::new(HashMap::new()),
            hls_cache: RwLock::new(HashMap::new()),
            offline_index_lock: std::sync::Mutex::new(()),
            started_at: Instant::now(),
            active_streams: AtomicU64::new(0),
            total_bytes_proxied: AtomicU64::new(0),
        });

        let app = Router::new()
            .route("/api/rust/health", get(handle_health))
            .route("/api/fetch", post(handle_fetch).options(handle_options))
            .route(
                "/api/audio/stream",
                get(handle_audio_stream)
                    .head(handle_audio_stream)
                    .options(handle_options),
            )
            .route(
                "/api/offline/download",
                post(handle_offline_download).options(handle_options),
            )
            .route(
                "/api/offline/tracks",
                get(handle_offline_list)
                    .delete(handle_offline_clear)
                    .options(handle_options),
            )
            .route(
                "/api/offline/tracks/{key}",
                delete(handle_offline_delete).options(handle_options),
            )
            .route(
                "/api/offline/meta",
                get(handle_offline_meta).options(handle_options),
            )
            .route(
                "/api/offline/art/{file_name}",
                get(handle_offline_art)
                    .head(handle_offline_art)
                    .options(handle_options),
            )
            .route(
                "/api/bg/live/{file_name}",
                get(handle_bg_live)
                    .head(handle_bg_live)
                    .options(handle_options),
            )
            .route("/api/bg/meta", get(handle_bg_meta).options(handle_options))
            .route(
                "/api/bg/upload",
                post(handle_bg_upload)
                    .options(handle_options)
                    .layer(DefaultBodyLimit::disable()),
            )
            .route(
                "/api/bg/live",
                delete(handle_bg_delete).options(handle_options),
            )
            .route(
                "/api/image-data-url",
                post(handle_image_data_url).options(handle_options),
            )
            .route("/{*path}", any(handle_fallback))
            .with_state(state.clone());

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

        tokio::spawn(async move {
            let server = axum::serve(listener, app).with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            });
            if let Err(e) = server.await {
                log::error!("SpotiMobai Rust proxy server exited with error: {e}");
            }
        });

        Ok(ProxyHandle {
            port,
            state,
            shutdown_tx: Some(shutdown_tx),
        })
    }
}

fn cors_headers() -> HeaderMap {
    let mut map = HeaderMap::new();
    map.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    map.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, POST, DELETE, OPTIONS"),
    );
    map.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("*"));
    map
}

fn json_error(status: StatusCode, code: &str, message: &str) -> Response {
    let body = json!({
        "error": {
            "code": code,
            "message": message,
        }
    });
    let mut resp = (status, Json(body)).into_response();
    resp.headers_mut().extend(cors_headers());
    resp
}

async fn handle_options() -> Response {
    let mut headers = cors_headers();
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
    (StatusCode::NO_CONTENT, headers).into_response()
}

async fn handle_fallback(method: Method) -> Response {
    if method == Method::OPTIONS {
        return handle_options().await;
    }
    json_error(StatusCode::NOT_FOUND, "NOT_FOUND", "Not found")
}

async fn handle_health(State(state): State<Arc<ProxyState>>) -> Response {
    let mut resp = (StatusCode::OK, Json(state.metrics())).into_response();
    resp.headers_mut().extend(cors_headers());
    resp
}

async fn handle_bg_meta(State(state): State<Arc<ProxyState>>) -> Response {
    let active: Option<LiveBgMeta> = live_bg::read_active(&state.bg_dir);
    let mut resp = (StatusCode::OK, Json(json!({ "active": active }))).into_response();
    resp.headers_mut().extend(cors_headers());
    resp
}

async fn handle_bg_delete(State(state): State<Arc<ProxyState>>) -> Response {
    let ok = live_bg::clear_active(&state.bg_dir);
    let mut resp = (StatusCode::OK, Json(json!({ "ok": ok }))).into_response();
    resp.headers_mut().extend(cors_headers());
    resp
}

async fn handle_bg_upload(State(state): State<Arc<ProxyState>>, body: Body) -> Response {
    let stream = body.into_data_stream();
    match live_bg::import_from_stream(&state.bg_dir, stream).await {
        Ok(meta) => {
            let mut resp = (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "fileName": meta.file_name,
                    "mime": meta.mime,
                    "mediaType": meta.media_type,
                    "sizeBytes": meta.size_bytes,
                    "updatedAtMs": meta.updated_at_ms,
                    "animated": meta.animated,
                    "url": format!("http://127.0.0.1:{}/api/bg/live/{}", state.port, meta.file_name),
                })),
            )
                .into_response();
            resp.headers_mut().extend(cors_headers());
            resp
        }
        Err(msg) => json_error(StatusCode::BAD_REQUEST, "LIVE_BG_IMPORT_ERROR", &msg),
    }
}

async fn handle_bg_live(
    State(state): State<Arc<ProxyState>>,
    AxumPath(file_name): AxumPath<String>,
    method: Method,
    req_headers: HeaderMap,
) -> Response {
    let Some(path) = live_bg::resolve_bg_file(&state.bg_dir, &file_name) else {
        return json_error(StatusCode::BAD_REQUEST, "INVALID_BG_NAME", "Invalid background file name");
    };
    let head_only = method == Method::HEAD;
    let range_header = req_headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let content_type = live_bg::guess_mime_from_name(&file_name);

    serve_disk_file(
        &path,
        content_type,
        None,
        range_header.as_deref(),
        head_only,
        "public, max-age=31536000, immutable",
        &state.total_bytes_proxied,
    )
    .await
}

async fn handle_fetch(
    State(state): State<Arc<ProxyState>>,
    Json(payload): Json<FetchProxyRequest>,
) -> Response {
    if payload.url.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "BAD_REQUEST", "url is required");
    }

    let method_str = payload.method.to_ascii_uppercase();
    let method = match method_str.as_str() {
        "GET" => reqwest::Method::GET,
        "HEAD" => reqwest::Method::HEAD,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        _ => reqwest::Method::POST,
    };

    let mut req = state.client.request(method.clone(), &payload.url);
    let mut has_ua = false;
    for (k, v) in &payload.headers {
        if k.eq_ignore_ascii_case("user-agent") {
            has_ua = true;
        }
        if k.eq_ignore_ascii_case("host") || k.eq_ignore_ascii_case("content-length") {
            continue;
        }
        req = req.header(k.as_str(), v.as_str());
    }
    if !has_ua {
        req = req.header("User-Agent", DEFAULT_USER_AGENT);
    }

    if let Some(body_text) = payload.body {
        if method != reqwest::Method::GET && method != reqwest::Method::HEAD {
            req = req.body(body_text);
        }
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "FETCH_PROXY_ERROR",
                &format!("Fetch failed: {e}"),
            );
        }
    };

    let status = resp.status().as_u16();
    let mut resp_headers: HashMap<String, String> = HashMap::new();
    for (k, v) in resp.headers() {
        let lower = k.as_str().to_ascii_lowercase();
        if lower == "content-encoding" || lower == "content-length" || lower == "transfer-encoding"
        {
            continue;
        }
        if let Ok(val) = v.to_str() {
            resp_headers
                .entry(lower)
                .and_modify(|existing| {
                    existing.push_str(", ");
                    existing.push_str(val);
                })
                .or_insert_with(|| val.to_string());
        }
    }

    let mut bytes_buf: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Ok(Some(chunk)) = stream.try_next().await {
        let remaining = MAX_FETCH_BODY_BYTES.saturating_sub(bytes_buf.len());
        if remaining == 0 {
            break;
        }
        let take = remaining.min(chunk.len());
        bytes_buf.extend_from_slice(&chunk[..take]);
    }

    let body_base64 = base64::engine::general_purpose::STANDARD.encode(&bytes_buf);
    let mut out = (
        StatusCode::OK,
        Json(FetchProxyResponse {
            status,
            headers: resp_headers,
            body_base64,
        }),
    )
        .into_response();
    out.headers_mut().extend(cors_headers());
    out
}

#[derive(serde::Deserialize)]
struct ImageDataUrlReq {
    url: String,
}

async fn handle_image_data_url(
    State(state): State<Arc<ProxyState>>,
    Json(payload): Json<ImageDataUrlReq>,
) -> Response {
    let data_url = fetch_image_data_url(&state.client, &payload.url).await;
    let mut out = (StatusCode::OK, Json(json!({ "dataUrl": data_url }))).into_response();
    out.headers_mut().extend(cors_headers());
    out
}

/// Fetches an image URL without CORS restrictions and encodes it as a `data:<mime>;base64,...` URL.
pub async fn fetch_image_data_url(client: &Client, url: &str) -> Option<String> {
    if url.trim().is_empty() {
        return None;
    }
    let resp = client
        .get(url)
        .header("User-Agent", DEFAULT_USER_AGENT)
        .header("Accept", "image/*")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|s| s.starts_with("image/"))
        .unwrap_or("image/jpeg")
        .to_string();

    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Ok(Some(chunk)) = stream.try_next().await {
        let remaining = MAX_IMAGE_DATA_URL_BYTES.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        let take = remaining.min(chunk.len());
        buf.extend_from_slice(&chunk[..take]);
    }
    if buf.is_empty() {
        return None;
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(&buf);
    Some(format!("data:{content_type};base64,{encoded}"))
}

async fn handle_audio_stream(
    State(state): State<Arc<ProxyState>>,
    method: Method,
    req_headers: HeaderMap,
    Query(raw_query): Query<HashMap<String, String>>,
) -> Response {
    let mut params: HashMap<String, String> = HashMap::new();
    for (k, v) in raw_query {
        if k == "token" || k == "__range" || v.is_empty() {
            continue;
        }
        params.insert(k, v);
    }

    let identifier = params.get("identifier").cloned().unwrap_or_default();
    let raw_uri = params.get("uri").cloned().unwrap_or_default();
    if identifier.is_empty() && raw_uri.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_STREAM_TARGET",
            "Provide a valid identifier or uri to stream.",
        );
    }

    let head_only = method == Method::HEAD;
    let range = req_headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let force_refresh = matches!(params.get("refresh").map(|s| s.as_str()), Some("1" | "true"));
    let cache_key = format!(
        "{}|{}|{}|{}",
        identifier,
        raw_uri,
        params.get("prefer").map(|s| s.as_str()).unwrap_or("opus"),
        params.get("source").map(|s| s.as_str()).unwrap_or("")
    );

    state.active_streams.fetch_add(1, Ordering::Relaxed);
    let response = serve_audio_request(
        &state,
        params,
        cache_key,
        range.as_deref(),
        head_only,
        force_refresh,
    )
    .await;
    state.active_streams.fetch_sub(1, Ordering::Relaxed);
    response
}

async fn serve_audio_request(
    state: &Arc<ProxyState>,
    params: HashMap<String, String>,
    cache_key: String,
    range: Option<&str>,
    head_only: bool,
    force_refresh: bool,
) -> Response {
    // 0. Always check persistent offline storage FIRST so downloaded songs play
    // 100% offline (Airplane Mode) with zero network or resolver calls.
    let identifier = params.get("identifier").map(|s| s.as_str()).unwrap_or("");
    let raw_uri = params.get("uri").map(|s| s.as_str()).unwrap_or("");
    if let Some((rec, audio_path)) =
        offline::find_offline_track(&state.offline_dir, identifier, raw_uri)
    {
        let meta_stream = ResolvedStream {
            url: String::new(),
            user_agent: None,
            headers: HashMap::new(),
            content_type: rec.content_type.clone(),
            codec: rec.codec.clone(),
            bitrate_kbps: rec.bitrate_kbps,
            sample_rate: rec.sample_rate,
            itag: rec.itag,
            loudness_db: rec.loudness_db,
            content_length: Some(rec.size_bytes),
            is_hls: false,
            source_provider: Some("offline".to_string()),
            expires_at: None,
        };
        let mut resp = serve_disk_file(
            &audio_path,
            &rec.content_type,
            Some(&meta_stream),
            range,
            head_only,
            "no-cache",
            &state.total_bytes_proxied,
        )
        .await;
        insert_custom_header(resp.headers_mut(), "x-audio-offline", "1");
        return resp;
    }

    let now = now_millis();
    let cached = if force_refresh {
        None
    } else {
        let mut guard = state.stream_cache.write().unwrap_or_else(|e| e.into_inner());
        match guard.get(&cache_key) {
            Some(entry) if entry.expires_at_ms > now => Some(entry.stream.clone()),
            Some(_) => {
                guard.remove(&cache_key);
                None
            }
            None => None,
        }
    };

    let mut stream = match cached {
        Some(s) => s,
        None => match state.resolver.resolve(params.clone()).await {
            Ok(s) if !s.url.is_empty() => {
                let mut ttl = STREAM_TTL_MS;
                if let Some(exp) = s.expires_at {
                    if exp > now {
                        ttl = ttl.min(exp - now);
                    }
                }
                if ttl < MIN_STREAM_TTL_MS {
                    ttl = MIN_STREAM_TTL_MS;
                }
                let expires_at_ms = now + ttl;
                if let Ok(mut guard) = state.stream_cache.write() {
                    guard.insert(
                        cache_key.clone(),
                        CachedStream {
                            stream: s.clone(),
                            expires_at_ms,
                        },
                    );
                }
                s
            }
            Ok(_) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "AUDIO_STREAM_RESOLVE_FAILED",
                    "Resolved stream was empty",
                );
            }
            Err(err) => {
                return json_error(StatusCode::SERVICE_UNAVAILABLE, &err.code, &err.message);
            }
        },
    };

    // Local content:// (Android SAF) or file:// URI
    if stream.url.starts_with("content://") {
        return serve_content_uri(state, &stream, range, head_only).await;
    }
    if stream.url.starts_with("file://") {
        let file_path = match url::Url::parse(&stream.url).ok().and_then(|u| u.to_file_path().ok())
        {
            Some(p) => p,
            None => PathBuf::from(stream.url.trim_start_matches("file://")),
        };
        let content_type = if stream.content_type.is_empty() {
            "audio/mpeg".to_string()
        } else {
            stream.content_type.clone()
        };
        return serve_disk_file(
            &file_path,
            &content_type,
            Some(&stream),
            range,
            head_only,
            "no-cache",
            &state.total_bytes_proxied,
        )
        .await;
    }

    // HLS playlist -> assemble into seekable cached .m4a
    let url_lower = stream.url.to_ascii_lowercase();
    let looks_hls = stream.is_hls
        || url_lower.ends_with(".m3u8")
        || url_lower.contains(".m3u8?");
    if looks_hls {
        let cached_file = if force_refresh {
            None
        } else {
            state
                .hls_cache
                .read()
                .ok()
                .and_then(|m| m.get(&cache_key).cloned())
                .filter(|p| p.is_file())
        };

        let file_path = match cached_file {
            Some(p) => p,
            None => match hls::assemble_hls(
                &state.client,
                &state.cache_dir,
                &stream.url,
                stream.effective_user_agent(),
                &stream.headers,
                DEFAULT_MAX_HLS_CACHE_BYTES,
            )
            .await
            {
                Ok(p) => {
                    if let Ok(mut guard) = state.hls_cache.write() {
                        guard.insert(cache_key.clone(), p.clone());
                    }
                    p
                }
                Err(e) => {
                    return json_error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "HLS_ASSEMBLE_ERROR",
                        &e,
                    );
                }
            },
        };
        if stream.codec.is_none() {
            stream.codec = Some("AAC".to_string());
        }
        let content_type = if stream.content_type.is_empty() {
            "audio/mp4".to_string()
        } else {
            stream.content_type.clone()
        };
        return serve_disk_file(
            &file_path,
            &content_type,
            Some(&stream),
            range,
            head_only,
            "no-cache",
            &state.total_bytes_proxied,
        )
        .await;
    }

    // Direct upstream HTTP stream; retry once with refresh=1 on 403/410
    match proxy_upstream_once(state, &stream, range, head_only).await {
        ProxyAttempt::Delivered(resp) => resp,
        ProxyAttempt::Expired => {
            if let Ok(mut guard) = state.stream_cache.write() {
                guard.remove(&cache_key);
            }
            let mut refreshed = params;
            refreshed.insert("refresh".to_string(), "1".to_string());
            let next = match state.resolver.resolve(refreshed).await {
                Ok(s) if !s.url.is_empty() => s,
                Ok(_) => {
                    return json_error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "AUDIO_STREAM_RESOLVE_FAILED",
                        "Resolved stream was empty",
                    );
                }
                Err(err) => {
                    return json_error(StatusCode::SERVICE_UNAVAILABLE, &err.code, &err.message);
                }
            };
            if let Ok(mut guard) = state.stream_cache.write() {
                guard.insert(
                    cache_key,
                    CachedStream {
                        stream: next.clone(),
                        expires_at_ms: now_millis() + STREAM_TTL_MS,
                    },
                );
            }
            match proxy_upstream_once(state, &next, range, head_only).await {
                ProxyAttempt::Delivered(resp) => resp,
                ProxyAttempt::Expired => json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "UPSTREAM_STREAM_ERROR",
                    "Upstream stream rejected the request",
                ),
            }
        }
    }
}

enum ProxyAttempt {
    Delivered(Response),
    Expired,
}

async fn proxy_upstream_once(
    state: &Arc<ProxyState>,
    stream: &ResolvedStream,
    range: Option<&str>,
    head_only: bool,
) -> ProxyAttempt {
    let mut req = state
        .client
        .get(&stream.url)
        .header("User-Agent", stream.effective_user_agent())
        .header("Accept", "*/*")
        .header("Accept-Language", "en-US,en;q=0.9");
    for (k, v) in &stream.headers {
        if !k.eq_ignore_ascii_case("user-agent") {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    if let Some(r) = range {
        req = req.header("Range", r);
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            return ProxyAttempt::Delivered(json_error(
                StatusCode::BAD_GATEWAY,
                "UPSTREAM_STREAM_ERROR",
                &format!("Upstream network error: {e}"),
            ));
        }
    };

    let status_u16 = resp.status().as_u16();
    if status_u16 == 403 || status_u16 == 410 {
        return ProxyAttempt::Expired;
    }
    if status_u16 >= 400 {
        return ProxyAttempt::Delivered(json_error(
            StatusCode::BAD_GATEWAY,
            "UPSTREAM_STREAM_ERROR",
            &format!("Upstream stream HTTP {status_u16}"),
        ));
    }

    let status = StatusCode::from_u16(status_u16).unwrap_or(StatusCode::OK);
    let mut headers = HeaderMap::new();
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));

    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if stream.content_type.is_empty() {
                "audio/webm"
            } else {
                &stream.content_type
            }
        });
    if let Ok(val) = HeaderValue::from_str(ct) {
        headers.insert(header::CONTENT_TYPE, val);
    }
    if let Some(cl) = resp.headers().get(header::CONTENT_LENGTH) {
        headers.insert(header::CONTENT_LENGTH, cl.clone());
    }
    if let Some(cr) = resp.headers().get(header::CONTENT_RANGE) {
        headers.insert(header::CONTENT_RANGE, cr.clone());
    }
    let ar = resp
        .headers()
        .get(header::ACCEPT_RANGES)
        .cloned()
        .unwrap_or_else(|| HeaderValue::from_static("bytes"));
    headers.insert(header::ACCEPT_RANGES, ar);
    append_audio_meta_headers(&mut headers, stream);

    if head_only {
        return ProxyAttempt::Delivered((status, headers, Body::empty()).into_response());
    }

    let counter = state.clone();
    let byte_stream = resp.bytes_stream().map_ok(move |chunk| {
        counter
            .total_bytes_proxied
            .fetch_add(chunk.len() as u64, Ordering::Relaxed);
        chunk
    });
    let body = Body::from_stream(byte_stream);
    ProxyAttempt::Delivered((status, headers, body).into_response())
}

async fn serve_content_uri(
    state: &Arc<ProxyState>,
    stream: &ResolvedStream,
    range: Option<&str>,
    head_only: bool,
) -> Response {
    let handle = match state.content_opener.open_content_uri(&stream.url).await {
        Ok(h) => h,
        Err(e) => {
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "LOCAL_FILE_ERROR", &e);
        }
    };

    let content_type = if !stream.content_type.is_empty() {
        stream.content_type.clone()
    } else {
        handle
            .content_type
            .unwrap_or_else(|| "audio/mpeg".to_string())
    };

    serve_open_file(
        handle.file,
        handle.size,
        &content_type,
        Some(stream),
        range,
        head_only,
        "no-cache",
        &state.total_bytes_proxied,
    )
    .await
}

async fn serve_disk_file(
    path: &Path,
    content_type: &str,
    stream_meta: Option<&ResolvedStream>,
    range: Option<&str>,
    head_only: bool,
    cache_control: &'static str,
    bytes_counter: &AtomicU64,
) -> Response {
    let file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => {
            return json_error(StatusCode::NOT_FOUND, "NOT_FOUND", "File not found");
        }
    };
    let size = file.metadata().await.ok().map(|m| m.len());
    serve_open_file(
        file,
        size,
        content_type,
        stream_meta,
        range,
        head_only,
        cache_control,
        bytes_counter,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn serve_open_file(
    mut file: tokio::fs::File,
    total_opt: Option<u64>,
    content_type: &str,
    stream_meta: Option<&ResolvedStream>,
    range: Option<&str>,
    head_only: bool,
    cache_control: &'static str,
    bytes_counter: &AtomicU64,
) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
    if let Ok(val) = HeaderValue::from_str(content_type) {
        headers.insert(header::CONTENT_TYPE, val);
    }
    if let Some(meta) = stream_meta {
        append_audio_meta_headers(&mut headers, meta);
    }

    let Some(total) = total_opt else {
        if head_only {
            return (StatusCode::OK, headers, Body::empty()).into_response();
        }
        let body = Body::from_stream(ReaderStream::with_capacity(file, 64 * 1024));
        return (StatusCode::OK, headers, body).into_response();
    };

    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));

    let (status, start, len) = match range {
        Some(range_header) => match parse_byte_range(range_header, total) {
            Ok(r) => {
                if let Ok(cr) =
                    HeaderValue::from_str(&format!("bytes {}-{}/{}", r.start, r.end, total))
                {
                    headers.insert(header::CONTENT_RANGE, cr);
                }
                (StatusCode::PARTIAL_CONTENT, r.start, r.len())
            }
            Err(()) => {
                if let Ok(cr) = HeaderValue::from_str(&format!("bytes */{total}")) {
                    headers.insert(header::CONTENT_RANGE, cr);
                }
                headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("0"));
                return (StatusCode::RANGE_NOT_SATISFIABLE, headers, Body::empty()).into_response();
            }
        },
        None => (StatusCode::OK, 0, total),
    };

    if let Ok(cl) = HeaderValue::from_str(&len.to_string()) {
        headers.insert(header::CONTENT_LENGTH, cl);
    }

    if head_only {
        return (status, headers, Body::empty()).into_response();
    }

    if start > 0 {
        if let Err(e) = file.seek(SeekFrom::Start(start)).await {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FILE_SEEK_ERROR",
                &format!("Failed to seek file: {e}"),
            );
        }
    }

    bytes_counter.fetch_add(len, Ordering::Relaxed);
    let limited = file.take(len);
    let body = Body::from_stream(ReaderStream::with_capacity(limited, 64 * 1024));
    (status, headers, body).into_response()
}

fn append_audio_meta_headers(headers: &mut HeaderMap, stream: &ResolvedStream) {
    if let Some(ref v) = stream.codec {
        insert_custom_header(headers, "x-audio-codec", v);
    }
    if let Some(v) = stream.bitrate_kbps {
        insert_custom_header(headers, "x-audio-bitrate", &v.to_string());
    }
    if let Some(v) = stream.sample_rate {
        insert_custom_header(headers, "x-audio-sample-rate", &v.to_string());
    }
    if let Some(v) = stream.itag {
        insert_custom_header(headers, "x-audio-itag", &v.to_string());
    }
    if let Some(v) = stream.loudness_db {
        insert_custom_header(headers, "x-audio-loudness-db", &v.to_string());
    }
}

fn insert_custom_header(headers: &mut HeaderMap, name: &'static str, value: &str) {
    if let (Ok(k), Ok(v)) = (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        headers.insert(k, v);
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct OfflineDownloadRequest {
    track: OfflineTrackInput,
    #[serde(default)]
    params: HashMap<String, String>,
}

async fn handle_offline_list(State(state): State<Arc<ProxyState>>) -> Response {
    let records = offline::list_existing_records(&state.offline_dir);
    let total_bytes: u64 = records.iter().map(|r| r.size_bytes).sum();
    let tracks: Vec<OfflineTrackResponse> = records
        .into_iter()
        .map(|rec| OfflineTrackResponse::from_record(rec, state.port))
        .collect();
    let mut resp = (
        StatusCode::OK,
        Json(json!({
            "tracks": tracks,
            "totalBytes": total_bytes,
        })),
    )
        .into_response();
    resp.headers_mut().extend(cors_headers());
    resp
}

async fn handle_offline_meta(
    State(state): State<Arc<ProxyState>>,
    Query(raw_query): Query<HashMap<String, String>>,
) -> Response {
    let identifier = raw_query.get("identifier").map(|s| s.as_str()).unwrap_or("");
    let uri = raw_query.get("uri").map(|s| s.as_str()).unwrap_or("");
    let body = match offline::find_offline_track(&state.offline_dir, identifier, uri) {
        Some((rec, _)) => json!({
            "found": true,
            "cacheKey": rec.cache_key,
            "codec": rec.codec,
            "bitrateKbps": rec.bitrate_kbps,
            "sampleRate": rec.sample_rate,
            "itag": rec.itag,
            "loudnessDb": rec.loudness_db,
            "contentLength": rec.size_bytes,
        }),
        None => json!({ "found": false }),
    };
    let mut resp = (StatusCode::OK, Json(body)).into_response();
    resp.headers_mut().extend(cors_headers());
    resp
}

async fn handle_offline_delete(
    State(state): State<Arc<ProxyState>>,
    AxumPath(key): AxumPath<String>,
) -> Response {
    match offline::remove_by_key(&state.offline_dir, &state.offline_index_lock, &key) {
        Ok(deleted) => {
            let mut resp = (StatusCode::OK, Json(json!({ "deleted": deleted }))).into_response();
            resp.headers_mut().extend(cors_headers());
            resp
        }
        Err(msg) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "OFFLINE_DELETE_ERROR", &msg),
    }
}

async fn handle_offline_clear(State(state): State<Arc<ProxyState>>) -> Response {
    match offline::clear_all(&state.offline_dir, &state.offline_index_lock) {
        Ok(count) => {
            let mut resp = (
                StatusCode::OK,
                Json(json!({ "deleted": true, "count": count })),
            )
                .into_response();
            resp.headers_mut().extend(cors_headers());
            resp
        }
        Err(msg) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "OFFLINE_CLEAR_ERROR", &msg),
    }
}

async fn handle_offline_art(
    State(state): State<Arc<ProxyState>>,
    AxumPath(file_name): AxumPath<String>,
    method: Method,
    req_headers: HeaderMap,
) -> Response {
    let Some(path) = offline::resolve_art_file(&state.offline_dir, &file_name) else {
        return json_error(StatusCode::BAD_REQUEST, "INVALID_ART_NAME", "Invalid artwork file name");
    };
    let head_only = method == Method::HEAD;
    let range_header = req_headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let content_type = offline::guess_art_mime(&file_name);

    serve_disk_file(
        &path,
        content_type,
        None,
        range_header.as_deref(),
        head_only,
        "public, max-age=31536000, immutable",
        &state.total_bytes_proxied,
    )
    .await
}

enum DirectDownloadOutcome {
    Saved { size_bytes: u64, content_type: String },
    Expired,
    Failed(String),
}

const OFFLINE_RANGE_CHUNK_BYTES: u64 = 1024 * 1024;

fn parse_content_range_total(header_val: &str) -> Option<u64> {
    let (_, total_str) = header_val.trim().rsplit_once('/')?;
    let t = total_str.trim();
    if t == "*" {
        return None;
    }
    t.parse::<u64>().ok().filter(|&v| v > 0)
}

async fn send_offline_chunk_request(
    client: &Client,
    stream: &ResolvedStream,
    range: Option<&str>,
) -> Result<reqwest::Response, reqwest::Error> {
    let mut req = client
        .get(&stream.url)
        .header("User-Agent", stream.effective_user_agent())
        .header("Accept", "*/*")
        .header("Accept-Language", "en-US,en;q=0.9");
    for (k, v) in &stream.headers {
        if !k.eq_ignore_ascii_case("user-agent") && !k.eq_ignore_ascii_case("range") {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    if let Some(r) = range {
        req = req.header("Range", r);
    }
    req.send().await
}

async fn download_direct_http_to_part(
    client: &Client,
    stream: &ResolvedStream,
    part_path: &Path,
) -> DirectDownloadOutcome {
    let mut file = match tokio::fs::File::create(part_path).await {
        Ok(f) => f,
        Err(e) => return DirectDownloadOutcome::Failed(format!("Could not create temp file: {e}")),
    };

    let mut content_type = if stream.content_type.is_empty() {
        "audio/webm".to_string()
    } else {
        stream.content_type.clone()
    };
    let mut known_total: Option<u64> = stream.content_length.filter(|&v| v > 0);
    if let Some(total) = known_total {
        if total > MAX_OFFLINE_SONG_BYTES {
            drop(file);
            let _ = tokio::fs::remove_file(part_path).await;
            return DirectDownloadOutcome::Failed(
                "Track exceeds the 250 MB offline download limit.".to_string(),
            );
        }
    }

    let mut offset: u64 = 0;
    let mut written: u64 = 0;

    loop {
        let end = match known_total {
            Some(total) => (offset + OFFLINE_RANGE_CHUNK_BYTES - 1).min(total - 1),
            None => offset + OFFLINE_RANGE_CHUNK_BYTES - 1,
        };
        let range_val = format!("bytes={offset}-{end}");

        let mut resp_res = send_offline_chunk_request(client, stream, Some(&range_val)).await;
        if resp_res.is_err() && offset > 0 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            resp_res = send_offline_chunk_request(client, stream, Some(&range_val)).await;
        }

        let mut resp = match resp_res {
            Ok(r) => r,
            Err(e) => {
                drop(file);
                let _ = tokio::fs::remove_file(part_path).await;
                return DirectDownloadOutcome::Failed(format!("Upstream network error: {e}"));
            }
        };

        let mut status_u16 = resp.status().as_u16();
        if status_u16 == 416 && offset == 0 {
            // Upstream rejected Range on offset 0; fall back to plain full GET.
            resp = match send_offline_chunk_request(client, stream, None).await {
                Ok(r) => r,
                Err(e) => {
                    drop(file);
                    let _ = tokio::fs::remove_file(part_path).await;
                    return DirectDownloadOutcome::Failed(format!("Upstream network error: {e}"));
                }
            };
            status_u16 = resp.status().as_u16();
        } else if status_u16 == 416 && offset > 0 {
            break;
        }

        if status_u16 == 403 || status_u16 == 410 {
            drop(file);
            let _ = tokio::fs::remove_file(part_path).await;
            return DirectDownloadOutcome::Expired;
        }
        if status_u16 >= 400 {
            drop(file);
            let _ = tokio::fs::remove_file(part_path).await;
            return DirectDownloadOutcome::Failed(format!("Upstream returned HTTP {status_u16}"));
        }

        if offset == 0 {
            if let Some(ct) = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .filter(|s| !s.trim().is_empty())
            {
                content_type = ct.to_string();
            }
        }

        if status_u16 == 206 {
            if let Some(cr) = resp
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
            {
                if let Some(total) = parse_content_range_total(cr) {
                    known_total = Some(total);
                    if total > MAX_OFFLINE_SONG_BYTES {
                        drop(file);
                        let _ = tokio::fs::remove_file(part_path).await;
                        return DirectDownloadOutcome::Failed(
                            "Track exceeds the 250 MB offline download limit.".to_string(),
                        );
                    }
                }
            }

            let mut chunk_written: u64 = 0;
            let mut byte_stream = resp.bytes_stream();
            while let Some(chunk_res) = byte_stream.try_next().await.transpose() {
                let chunk = match chunk_res {
                    Ok(c) => c,
                    Err(e) => {
                        drop(file);
                        let _ = tokio::fs::remove_file(part_path).await;
                        return DirectDownloadOutcome::Failed(format!("Download interrupted: {e}"));
                    }
                };
                if written.saturating_add(chunk.len() as u64) > MAX_OFFLINE_SONG_BYTES {
                    drop(file);
                    let _ = tokio::fs::remove_file(part_path).await;
                    return DirectDownloadOutcome::Failed(
                        "Track exceeds the 250 MB offline download limit.".to_string(),
                    );
                }
                if let Err(e) = file.write_all(&chunk).await {
                    drop(file);
                    let _ = tokio::fs::remove_file(part_path).await;
                    return DirectDownloadOutcome::Failed(format!("Disk write error: {e}"));
                }
                chunk_written = chunk_written.saturating_add(chunk.len() as u64);
                written = written.saturating_add(chunk.len() as u64);
            }

            if chunk_written == 0 {
                break;
            }
            offset = offset.saturating_add(chunk_written);
            if let Some(total) = known_total {
                if offset >= total {
                    break;
                }
            } else if chunk_written < OFFLINE_RANGE_CHUNK_BYTES {
                break;
            }
        } else {
            // Upstream returned HTTP 200 (full body)
            if offset > 0 {
                drop(file);
                let _ = tokio::fs::remove_file(part_path).await;
                return DirectDownloadOutcome::Failed(
                    "Upstream ignored Range header on subsequent chunk.".to_string(),
                );
            }
            let mut byte_stream = resp.bytes_stream();
            while let Some(chunk_res) = byte_stream.try_next().await.transpose() {
                let chunk = match chunk_res {
                    Ok(c) => c,
                    Err(e) => {
                        drop(file);
                        let _ = tokio::fs::remove_file(part_path).await;
                        return DirectDownloadOutcome::Failed(format!("Download interrupted: {e}"));
                    }
                };
                if written.saturating_add(chunk.len() as u64) > MAX_OFFLINE_SONG_BYTES {
                    drop(file);
                    let _ = tokio::fs::remove_file(part_path).await;
                    return DirectDownloadOutcome::Failed(
                        "Track exceeds the 250 MB offline download limit.".to_string(),
                    );
                }
                if let Err(e) = file.write_all(&chunk).await {
                    drop(file);
                    let _ = tokio::fs::remove_file(part_path).await;
                    return DirectDownloadOutcome::Failed(format!("Disk write error: {e}"));
                }
                written = written.saturating_add(chunk.len() as u64);
            }
            break;
        }
    }

    if written == 0 {
        drop(file);
        let _ = tokio::fs::remove_file(part_path).await;
        return DirectDownloadOutcome::Failed("Downloaded audio stream was empty.".to_string());
    }

    if let Err(e) = file.flush().await {
        drop(file);
        let _ = tokio::fs::remove_file(part_path).await;
        return DirectDownloadOutcome::Failed(format!("Disk flush error: {e}"));
    }
    drop(file);

    DirectDownloadOutcome::Saved {
        size_bytes: written,
        content_type,
    }
}

async fn handle_offline_download(
    State(state): State<Arc<ProxyState>>,
    Json(payload): Json<OfflineDownloadRequest>,
) -> Response {
    let started = Instant::now();
    let track = payload.track;
    let identifier = track.identifier.trim().to_string();
    let raw_uri = track.uri.clone().unwrap_or_default().trim().to_string();
    log::info!("Offline download requested: id={identifier}");

    if identifier.is_empty() && raw_uri.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_OFFLINE_TRACK",
            "Track identifier or URI is required.",
        );
    }
    if track.is_stream {
        return json_error(
            StatusCode::BAD_REQUEST,
            "OFFLINE_STREAM_UNSUPPORTED",
            "Live streams cannot be downloaded for offline playback.",
        );
    }

    // Idempotent: if already saved on disk, return immediately
    if let Some((existing, _)) =
        offline::find_offline_track(&state.offline_dir, &identifier, &raw_uri)
    {
        let out = OfflineTrackResponse::from_record(existing, state.port);
        let mut resp = (StatusCode::OK, Json(out)).into_response();
        resp.headers_mut().extend(cors_headers());
        return resp;
    }

    let mut params = payload.params;
    if !identifier.is_empty() {
        params.entry("identifier".to_string()).or_insert_with(|| identifier.clone());
    }
    if !raw_uri.is_empty() {
        params.entry("uri".to_string()).or_insert_with(|| raw_uri.clone());
    }
    if !track.title.trim().is_empty() {
        params.entry("title".to_string()).or_insert_with(|| track.title.clone());
    }
    if !track.author.trim().is_empty() {
        params.entry("author".to_string()).or_insert_with(|| track.author.clone());
    }
    if track.duration_ms > 0 {
        params
            .entry("durationMs".to_string())
            .or_insert_with(|| track.duration_ms.to_string());
    }
    if !track.source.trim().is_empty() {
        params.entry("source".to_string()).or_insert_with(|| track.source.clone());
    }
    if let Some(ref isrc) = track.isrc {
        if !isrc.trim().is_empty() {
            params.entry("isrc".to_string()).or_insert_with(|| isrc.clone());
        }
    }
    params.entry("prefer".to_string()).or_insert_with(|| "opus".to_string());

    let stream_cache_key = format!(
        "{}|{}|{}|{}",
        identifier,
        raw_uri,
        params.get("prefer").map(|s| s.as_str()).unwrap_or("opus"),
        params.get("source").map(|s| s.as_str()).unwrap_or("")
    );

    let now = now_millis();
    let cached_stream = {
        let mut guard = state.stream_cache.write().unwrap_or_else(|e| e.into_inner());
        match guard.get(&stream_cache_key) {
            Some(entry) if entry.expires_at_ms > now => Some(entry.stream.clone()),
            Some(_) => {
                guard.remove(&stream_cache_key);
                None
            }
            None => None,
        }
    };

    let mut stream = match cached_stream {
        Some(s) => s,
        None => match state.resolver.resolve(params.clone()).await {
            Ok(s) if !s.url.is_empty() => s,
            Ok(_) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "AUDIO_STREAM_RESOLVE_FAILED",
                    "Resolved stream was empty",
                );
            }
            Err(err) => {
                return json_error(StatusCode::SERVICE_UNAVAILABLE, &err.code, &err.message);
            }
        },
    };

    let cache_key = offline::compute_cache_key(&identifier, track.uri.as_deref());
    let temp_part = state.offline_dir.join(format!("{cache_key}.part"));

    let url_lower = stream.url.to_ascii_lowercase();
    let looks_hls =
        stream.is_hls || url_lower.ends_with(".m3u8") || url_lower.contains(".m3u8?");

    let (size_bytes, final_content_type, final_codec) = if stream.url.starts_with("file://") {
        let src_path = match url::Url::parse(&stream.url)
            .ok()
            .and_then(|u| u.to_file_path().ok())
        {
            Some(p) => p,
            None => PathBuf::from(stream.url.trim_start_matches("file://")),
        };
        match tokio::fs::copy(&src_path, &temp_part).await {
            Ok(bytes) if bytes > 0 => {
                let ct = if stream.content_type.is_empty() {
                    "audio/mpeg".to_string()
                } else {
                    stream.content_type.clone()
                };
                (bytes, ct, stream.codec.clone())
            }
            Ok(_) => {
                let _ = tokio::fs::remove_file(&temp_part).await;
                return json_error(
                    StatusCode::BAD_GATEWAY,
                    "OFFLINE_DOWNLOAD_FAILED",
                    "Local audio file was empty.",
                );
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&temp_part).await;
                return json_error(
                    StatusCode::BAD_GATEWAY,
                    "OFFLINE_DOWNLOAD_FAILED",
                    &format!("Could not copy local file: {e}"),
                );
            }
        }
    } else if looks_hls {
        let assembled_path = match hls::assemble_hls(
            &state.client,
            &state.cache_dir,
            &stream.url,
            stream.effective_user_agent(),
            &stream.headers,
            DEFAULT_MAX_HLS_CACHE_BYTES,
        )
        .await
        {
            Ok(p) => p,
            Err(e) => {
                return json_error(StatusCode::SERVICE_UNAVAILABLE, "HLS_ASSEMBLE_ERROR", &e);
            }
        };
        match tokio::fs::copy(&assembled_path, &temp_part).await {
            Ok(bytes) if bytes > 0 => {
                let ct = if stream.content_type.is_empty() {
                    "audio/mp4".to_string()
                } else {
                    stream.content_type.clone()
                };
                let codec = stream.codec.clone().or_else(|| Some("AAC".to_string()));
                (bytes, ct, codec)
            }
            Ok(_) => {
                let _ = tokio::fs::remove_file(&temp_part).await;
                return json_error(
                    StatusCode::BAD_GATEWAY,
                    "OFFLINE_DOWNLOAD_FAILED",
                    "Assembled HLS audio was empty.",
                );
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&temp_part).await;
                return json_error(
                    StatusCode::BAD_GATEWAY,
                    "OFFLINE_DOWNLOAD_FAILED",
                    &format!("Failed saving assembled HLS file: {e}"),
                );
            }
        }
    } else {
        match download_direct_http_to_part(&state.client, &stream, &temp_part).await {
            DirectDownloadOutcome::Saved {
                size_bytes,
                content_type,
            } => (size_bytes, content_type, stream.codec.clone()),
            DirectDownloadOutcome::Expired => {
                if let Ok(mut guard) = state.stream_cache.write() {
                    guard.remove(&stream_cache_key);
                }
                let mut refreshed = params.clone();
                refreshed.insert("refresh".to_string(), "1".to_string());
                stream = match state.resolver.resolve(refreshed).await {
                    Ok(s) if !s.url.is_empty() => s,
                    Ok(_) => {
                        return json_error(
                            StatusCode::SERVICE_UNAVAILABLE,
                            "AUDIO_STREAM_RESOLVE_FAILED",
                            "Resolved stream was empty on retry",
                        );
                    }
                    Err(err) => {
                        return json_error(
                            StatusCode::SERVICE_UNAVAILABLE,
                            &err.code,
                            &err.message,
                        );
                    }
                };
                match download_direct_http_to_part(&state.client, &stream, &temp_part).await {
                    DirectDownloadOutcome::Saved {
                        size_bytes,
                        content_type,
                    } => (size_bytes, content_type, stream.codec.clone()),
                    DirectDownloadOutcome::Expired => {
                        return json_error(
                            StatusCode::BAD_GATEWAY,
                            "OFFLINE_DOWNLOAD_FAILED",
                            "Upstream stream rejected the download request.",
                        );
                    }
                    DirectDownloadOutcome::Failed(msg) => {
                        return json_error(
                            StatusCode::BAD_GATEWAY,
                            "OFFLINE_DOWNLOAD_FAILED",
                            &msg,
                        );
                    }
                }
            }
            DirectDownloadOutcome::Failed(msg) => {
                return json_error(StatusCode::BAD_GATEWAY, "OFFLINE_DOWNLOAD_FAILED", &msg);
            }
        }
    };

    let ext = offline::extension_for_audio(&final_content_type, &stream.url);
    let file_name = format!("{cache_key}.{ext}");
    let final_path = state.offline_dir.join(&file_name);
    if let Err(e) = tokio::fs::rename(&temp_part, &final_path).await {
        let _ = tokio::fs::remove_file(&temp_part).await;
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "OFFLINE_SAVE_ERROR",
            &format!("Could not finalize offline audio file: {e}"),
        );
    }

    let artwork_file_name = offline::download_artwork_best_effort(
        &state.client,
        &state.offline_dir,
        &cache_key,
        track.artwork_url.as_deref(),
    )
    .await;

    let saved_at = now_millis();
    let record = OfflineTrackRecord {
        cache_key,
        file_name,
        artwork_file_name,
        content_type: final_content_type,
        codec: final_codec,
        bitrate_kbps: stream.bitrate_kbps,
        sample_rate: stream.sample_rate,
        itag: stream.itag,
        loudness_db: stream.loudness_db,
        size_bytes,
        cached_at_ms: saved_at,
        last_accessed_at_ms: saved_at,
        track,
    };

    if let Err(e) = offline::upsert_record(&state.offline_dir, &state.offline_index_lock, record.clone()) {
        log::warn!("Offline download index error for {identifier}: {e}");
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "OFFLINE_INDEX_ERROR", &e);
    }

    log::info!(
        "Offline download complete: id={identifier} provider={} bytes={size_bytes} elapsed_ms={}",
        stream.source_provider.as_deref().unwrap_or("unknown"),
        started.elapsed().as_millis()
    );
    let out = OfflineTrackResponse::from_record(record, state.port);
    let mut resp = (StatusCode::OK, Json(out)).into_response();
    resp.headers_mut().extend(cors_headers());
    resp
}
