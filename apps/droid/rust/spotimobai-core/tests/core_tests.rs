use axum::http::StatusCode;
use axum::routing::get;
use axum::Router;
use spotimobai_core::hls::{parse_m3u8, ParsedPlaylist};
use spotimobai_core::live_bg::detect_media_magic;
use spotimobai_core::proxy::BoxFuture;
use spotimobai_core::{
    parse_byte_range, ByteRange, NoopContentOpener, ProxyServer, ResolveError, ResolvedStream,
    StreamResolver,
};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::net::TcpListener;

#[test]
fn test_detect_media_magic_formats() {
    let png = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    let d = detect_media_magic(&png).expect("png");
    assert_eq!(d.mime, "image/png");
    assert_eq!(d.media_type, "image");
    assert!(!d.animated);

    let jpg = [0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0];
    let d = detect_media_magic(&jpg).expect("jpg");
    assert_eq!(d.mime, "image/jpeg");
    assert!(!d.animated);

    let gif = b"GIF89a\x01\x00\x01\x00";
    let d = detect_media_magic(gif).expect("gif");
    assert_eq!(d.mime, "image/gif");
    assert!(d.animated);

    let static_webp = b"RIFF\x24\x00\x00\x00WEBPVP8 \x18\x00\x00\x00";
    let d = detect_media_magic(static_webp).expect("static webp");
    assert_eq!(d.mime, "image/webp");
    assert!(!d.animated);

    let anim_webp = b"RIFF\x40\x00\x00\x00WEBPVP8X\x0A\x00\x00\x00\x02\x00\x00\x00ANIM\x06\x00";
    let d = detect_media_magic(anim_webp).expect("anim webp");
    assert_eq!(d.mime, "image/webp");
    assert!(d.animated);

    let mp4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom";
    let d = detect_media_magic(mp4).expect("mp4");
    assert_eq!(d.mime, "video/mp4");
    assert_eq!(d.media_type, "video");
    assert!(d.animated);

    let webm = [0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81];
    let d = detect_media_magic(&webm).expect("webm");
    assert_eq!(d.mime, "video/webm");
    assert_eq!(d.media_type, "video");
    assert!(d.animated);

    assert!(detect_media_magic(b"not a valid media file").is_none());
}

#[test]
fn test_resolved_stream_deserializes_js_nulls_and_floats() {
    let raw = r#"{
        "url": "https://example.com/audio.webm",
        "userAgent": null,
        "headers": null,
        "contentType": null,
        "codec": "Opus 48kHz",
        "bitrateKbps": 128.6,
        "sampleRate": 48000.0,
        "itag": 251.0,
        "loudnessDb": -1.4,
        "contentLength": null,
        "isHls": null,
        "sourceProvider": "youtube",
        "expiresAt": 1798463999000.0
    }"#;
    let parsed: ResolvedStream = serde_json::from_str(raw).expect("parse JS ResolvedStream");
    assert_eq!(parsed.url, "https://example.com/audio.webm");
    assert!(parsed.headers.is_empty());
    assert_eq!(parsed.content_type, "audio/webm");
    assert_eq!(parsed.bitrate_kbps, Some(129));
    assert_eq!(parsed.sample_rate, Some(48000));
    assert_eq!(parsed.itag, Some(251));
    assert_eq!(parsed.expires_at, Some(1798463999000));
    assert!(!parsed.is_hls);

    let fetch_raw = r#"{"url":"https://example.com","method":null,"headers":null,"body":null}"#;
    let req: spotimobai_core::FetchProxyRequest =
        serde_json::from_str(fetch_raw).expect("parse FetchProxyRequest with nulls");
    assert_eq!(req.method, "GET");
    assert!(req.headers.is_empty());
}

#[test]
fn test_parse_byte_range() {
    assert_eq!(
        parse_byte_range("bytes=0-99", 1000),
        Ok(ByteRange { start: 0, end: 99 })
    );
    assert_eq!(
        parse_byte_range("bytes=500-", 1000),
        Ok(ByteRange {
            start: 500,
            end: 999
        })
    );
    assert_eq!(
        parse_byte_range("bytes=-100", 1000),
        Ok(ByteRange {
            start: 900,
            end: 999
        })
    );
    assert_eq!(
        parse_byte_range("bytes=0-5000", 1000),
        Ok(ByteRange { start: 0, end: 999 })
    );
    assert!(parse_byte_range("bytes=1000-1005", 1000).is_err());
    assert!(parse_byte_range("bytes=500-400", 1000).is_err());
    assert!(parse_byte_range("items=0-10", 1000).is_err());
}

#[test]
fn test_parse_hls_playlists() {
    let master = "\
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS=\"mp4a.40.2\"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=256000,CODECS=\"mp4a.40.2\"
high/index.m3u8
";
    let parsed = parse_m3u8(master, "https://cdn.example.com/hls/master.m3u8").expect("master");
    assert_eq!(
        parsed,
        ParsedPlaylist::Master {
            best_variant_url: "https://cdn.example.com/hls/high/index.m3u8".to_string()
        }
    );

    let media = "\
#EXTM3U
#EXT-X-MAP:URI=\"init.mp4\"
#EXTINF:4.0,
seg1.m4s
#EXTINF:4.0,
seg2.m4s
";
    let parsed =
        parse_m3u8(media, "https://cdn.example.com/hls/high/index.m3u8").expect("media");
    assert_eq!(
        parsed,
        ParsedPlaylist::Media {
            init_url: Some("https://cdn.example.com/hls/high/init.mp4".to_string()),
            segment_urls: vec![
                "https://cdn.example.com/hls/high/seg1.m4s".to_string(),
                "https://cdn.example.com/hls/high/seg2.m4s".to_string(),
            ]
        }
    );
}

struct MockResolver {
    local_file_url: String,
    expired_url: String,
    fresh_url: String,
    calls: AtomicUsize,
}

impl StreamResolver for MockResolver {
    fn resolve(
        &self,
        params: HashMap<String, String>,
    ) -> BoxFuture<'_, Result<ResolvedStream, ResolveError>> {
        let local_url = self.local_file_url.clone();
        let expired_url = self.expired_url.clone();
        let fresh_url = self.fresh_url.clone();
        let call_num = self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            let id = params.get("identifier").map(|s| s.as_str()).unwrap_or("");
            if id == "local-test" {
                return Ok(ResolvedStream {
                    url: local_url,
                    user_agent: None,
                    headers: HashMap::new(),
                    content_type: "audio/mpeg".to_string(),
                    codec: Some("MP3".to_string()),
                    bitrate_kbps: Some(320),
                    sample_rate: Some(48000),
                    itag: None,
                    loudness_db: None,
                    content_length: None,
                    is_hls: false,
                    source_provider: Some("local".to_string()),
                    expires_at: None,
                });
            }
            if id == "retry-test" {
                let is_refresh = params.get("refresh").map(|s| s.as_str()) == Some("1");
                let url = if is_refresh || call_num > 0 {
                    fresh_url
                } else {
                    expired_url
                };
                return Ok(ResolvedStream {
                    url,
                    user_agent: None,
                    headers: HashMap::new(),
                    content_type: "audio/webm".to_string(),
                    codec: Some("Opus".to_string()),
                    bitrate_kbps: Some(160),
                    sample_rate: Some(48000),
                    itag: Some(251),
                    loudness_db: Some(-1.5),
                    content_length: None,
                    is_hls: false,
                    source_provider: Some("youtube".to_string()),
                    expires_at: None,
                });
            }
            Err(ResolveError::new("NOT_FOUND", "Unknown mock track"))
        })
    }
}

#[tokio::test]
async fn test_proxy_live_bg_audio_stream_and_fetch() {
    let temp = tempfile::tempdir().expect("tempdir");
    let cache_dir = temp.path().join("cache");
    let files_dir = temp.path().join("files");

    // Create a local audio file for file:// streaming test
    let audio_path = temp.path().join("sample.mp3");
    let sample_audio: Vec<u8> = (0u8..=255).cycle().take(1024).collect();
    std::fs::write(&audio_path, &sample_audio).expect("write audio");
    let local_file_url = url::Url::from_file_path(&audio_path)
        .expect("file url")
        .to_string();

    // Spin up a tiny mock upstream server for /api/fetch and 403->refresh retry
    let upstream_listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("upstream bind");
    let upstream_port = upstream_listener.local_addr().unwrap().port();
    let upstream_app = Router::new()
        .route("/expired", get(|| async { StatusCode::FORBIDDEN }))
        .route("/fresh", get(|| async { (StatusCode::OK, "FRESH_AUDIO_BYTES") }))
        .route("/echo", get(|| async { (StatusCode::OK, "HELLO_FETCH_RELAY") }));
    tokio::spawn(async move {
        let _ = axum::serve(upstream_listener, upstream_app).await;
    });

    let resolver = Arc::new(MockResolver {
        local_file_url,
        expired_url: format!("http://127.0.0.1:{upstream_port}/expired"),
        fresh_url: format!("http://127.0.0.1:{upstream_port}/fresh"),
        calls: AtomicUsize::new(0),
    });

    let mut handle = ProxyServer::start(
        cache_dir,
        files_dir,
        resolver,
        Arc::new(NoopContentOpener),
    )
    .await
    .expect("start proxy");

    let base = format!("http://127.0.0.1:{}", handle.port);
    let client = reqwest::Client::new();

    // 1. Health endpoint
    let health: serde_json::Value = client
        .get(format!("{base}/api/rust/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["engine"], "rust-spotimobai-core");
    assert_eq!(health["port"], handle.port);

    // 2. Live BG upload (synthetic MP4), meta, HTTP 206 Range streaming, and delete
    let mut mp4_bytes = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom".to_vec();
    mp4_bytes.extend_from_slice(&vec![0xAB; 256]);
    let upload_resp: serde_json::Value = client
        .post(format!("{base}/api/bg/upload"))
        .body(mp4_bytes.clone())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(upload_resp["ok"], true);
    assert_eq!(upload_resp["mediaType"], "video");
    assert_eq!(upload_resp["mime"], "video/mp4");
    let bg_file = upload_resp["fileName"].as_str().unwrap().to_string();

    let range_resp = client
        .get(format!("{base}/api/bg/live/{bg_file}"))
        .header("Range", "bytes=0-15")
        .send()
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range_resp.headers().get("access-control-allow-origin").unwrap(),
        "*"
    );
    assert_eq!(range_resp.headers().get("content-type").unwrap(), "video/mp4");
    assert_eq!(
        range_resp.headers().get("content-range").unwrap(),
        &format!("bytes 0-15/{}", mp4_bytes.len())
    );
    let chunk = range_resp.bytes().await.unwrap();
    assert_eq!(chunk.as_ref(), &mp4_bytes[0..16]);

    // Delete Live BG -> subsequent GET returns 404
    let del_resp = client
        .delete(format!("{base}/api/bg/live"))
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);
    let after_del = client
        .get(format!("{base}/api/bg/live/{bg_file}"))
        .send()
        .await
        .unwrap();
    assert_eq!(after_del.status(), StatusCode::NOT_FOUND);

    // 3. Local audio stream with HTTP 206 Range and X-Audio-Codec header
    let audio_resp = client
        .get(format!("{base}/api/audio/stream?identifier=local-test"))
        .header("Range", "bytes=10-29")
        .send()
        .await
        .unwrap();
    assert_eq!(audio_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(audio_resp.headers().get("x-audio-codec").unwrap(), "MP3");
    let audio_slice = audio_resp.bytes().await.unwrap();
    assert_eq!(audio_slice.as_ref(), &sample_audio[10..30]);

    // 4. Upstream 403 -> automatic refresh retry
    let retry_resp = client
        .get(format!("{base}/api/audio/stream?identifier=retry-test"))
        .send()
        .await
        .unwrap();
    assert_eq!(retry_resp.status(), StatusCode::OK);
    assert_eq!(retry_resp.text().await.unwrap(), "FRESH_AUDIO_BYTES");

    // 5. POST /api/fetch relay
    let relay_resp: serde_json::Value = client
        .post(format!("{base}/api/fetch"))
        .json(&serde_json::json!({
            "url": format!("http://127.0.0.1:{upstream_port}/echo"),
            "method": "GET"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(relay_resp["status"], 200);
    use base64::Engine as _;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(relay_resp["bodyBase64"].as_str().unwrap())
        .unwrap();
    assert_eq!(decoded, b"HELLO_FETCH_RELAY");

    handle.shutdown();
}

struct ToggleOfflineResolver {
    audio_url: String,
    offline_mode: Arc<std::sync::atomic::AtomicBool>,
    resolve_calls: Arc<AtomicUsize>,
}

impl StreamResolver for ToggleOfflineResolver {
    fn resolve(
        &self,
        _params: HashMap<String, String>,
    ) -> BoxFuture<'_, Result<ResolvedStream, ResolveError>> {
        let audio_url = self.audio_url.clone();
        let is_offline = self.offline_mode.load(Ordering::SeqCst);
        self.resolve_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            if is_offline {
                return Err(ResolveError::new(
                    "OFFLINE_NO_NETWORK",
                    "Simulated Airplane Mode — no internet",
                ));
            }
            Ok(ResolvedStream {
                url: audio_url,
                user_agent: None,
                headers: HashMap::new(),
                content_type: "audio/webm".to_string(),
                codec: Some("Opus 48kHz".to_string()),
                bitrate_kbps: Some(128),
                sample_rate: Some(48000),
                itag: Some(251),
                loudness_db: Some(-1.2),
                content_length: None,
                is_hls: false,
                source_provider: Some("youtube".to_string()),
                expires_at: None,
            })
        })
    }
}

#[tokio::test]
async fn test_offline_download_and_zero_network_playback() {
    let temp = tempfile::tempdir().expect("tempdir");
    let cache_dir = temp.path().join("cache");
    let files_dir = temp.path().join("files");

    let synthetic_audio: Vec<u8> = (0u8..=255).cycle().take(65_536).collect();
    let audio_for_route = synthetic_audio.clone();

    let upstream_listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("upstream bind");
    let upstream_port = upstream_listener.local_addr().unwrap().port();
    let upstream_app = Router::new().route(
        "/song.webm",
        get(move || {
            let body = audio_for_route.clone();
            async move {
                (
                    StatusCode::OK,
                    [("content-type", "audio/webm")],
                    body,
                )
            }
        }),
    );
    tokio::spawn(async move {
        let _ = axum::serve(upstream_listener, upstream_app).await;
    });

    let offline_mode = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let resolve_calls = Arc::new(AtomicUsize::new(0));
    let resolver = Arc::new(ToggleOfflineResolver {
        audio_url: format!("http://127.0.0.1:{upstream_port}/song.webm"),
        offline_mode: offline_mode.clone(),
        resolve_calls: resolve_calls.clone(),
    });

    let mut handle = ProxyServer::start(
        cache_dir,
        files_dir.clone(),
        resolver,
        Arc::new(NoopContentOpener),
    )
    .await
    .expect("start proxy");

    let base = format!("http://127.0.0.1:{}", handle.port);
    let client = reqwest::Client::new();

    // 1. Download track while online
    let dl_resp: serde_json::Value = client
        .post(format!("{base}/api/offline/download"))
        .json(&serde_json::json!({
            "track": {
                "identifier": "yt:abcdefghijk",
                "title": "Offline Test Song",
                "author": "Test Artist",
                "durationMs": 180000.0,
                "uri": "https://music.youtube.com/watch?v=abcdefghijk",
                "artworkUrl": null,
                "source": "ytmusic",
                "isStream": false,
                "isSeekable": true
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(dl_resp["sizeBytes"], 65_536);
    assert_eq!(dl_resp["codec"], "Opus 48kHz");
    let cache_key = dl_resp["cacheKey"].as_str().unwrap().to_string();
    let file_name = dl_resp["fileName"].as_str().unwrap().to_string();
    assert!(files_dir.join("offline-songs").join(&file_name).is_file());

    // 2. List offline tracks & check health metrics
    let list_resp: serde_json::Value = client
        .get(format!("{base}/api/offline/tracks"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_resp["totalBytes"], 65_536);
    assert_eq!(list_resp["tracks"].as_array().unwrap().len(), 1);

    let health: serde_json::Value = client
        .get(format!("{base}/api/rust/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["offlineTracksCount"], 1);
    assert_eq!(health["offlineBytes"], 65_536);

    // 3. Flip into Airplane Mode (resolver always fails!)
    offline_mode.store(true, Ordering::SeqCst);
    let calls_before_offline = resolve_calls.load(Ordering::SeqCst);

    // 4. Stream with Range header using exact ID -> HTTP 206 directly from disk, zero resolver calls
    let offline_stream = client
        .get(format!("{base}/api/audio/stream?identifier=yt:abcdefghijk"))
        .header("Range", "bytes=100-199")
        .send()
        .await
        .unwrap();
    assert_eq!(offline_stream.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(offline_stream.headers().get("x-audio-offline").unwrap(), "1");
    assert_eq!(
        offline_stream.headers().get("x-audio-codec").unwrap(),
        "Opus 48kHz"
    );
    let slice = offline_stream.bytes().await.unwrap();
    assert_eq!(slice.as_ref(), &synthetic_audio[100..200]);
    assert_eq!(resolve_calls.load(Ordering::SeqCst), calls_before_offline);

    // 5. Stream using bare 11-char YouTube ID variant -> still matches offline file!
    let variant_stream = client
        .get(format!("{base}/api/audio/stream?identifier=abcdefghijk"))
        .header("Range", "bytes=0-15")
        .send()
        .await
        .unwrap();
    assert_eq!(variant_stream.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(variant_stream.headers().get("x-audio-offline").unwrap(), "1");
    assert_eq!(
        variant_stream.bytes().await.unwrap().as_ref(),
        &synthetic_audio[0..16]
    );
    assert_eq!(resolve_calls.load(Ordering::SeqCst), calls_before_offline);

    // 6. Check /api/offline/meta
    let meta_resp: serde_json::Value = client
        .get(format!("{base}/api/offline/meta?identifier=yt:abcdefghijk"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(meta_resp["found"], true);
    assert_eq!(meta_resp["codec"], "Opus 48kHz");

    // 7. Delete offline track -> verify removed & subsequent stream fails in offline mode
    let del_resp: serde_json::Value = client
        .delete(format!("{base}/api/offline/tracks/{cache_key}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_resp["deleted"], true);

    let list_after: serde_json::Value = client
        .get(format!("{base}/api/offline/tracks"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_after["tracks"].as_array().unwrap().len(), 0);

    let after_delete_stream = client
        .get(format!("{base}/api/audio/stream?identifier=yt:abcdefghijk"))
        .send()
        .await
        .unwrap();
    assert_eq!(after_delete_stream.status(), StatusCode::SERVICE_UNAVAILABLE);

    handle.shutdown();
}

#[tokio::test]
async fn test_offline_download_chunked_range_assembly() {
    let temp = tempfile::tempdir().expect("tempdir");
    let cache_dir = temp.path().join("cache");
    let files_dir = temp.path().join("files");

    // 2.5 MiB synthetic buffer -> requires 3 x 1 MiB Range chunks
    let total_len: usize = 2_600_000;
    let payload: Arc<Vec<u8>> = Arc::new((0..total_len).map(|i| ((i * 31) % 251) as u8).collect());
    let range_requests = Arc::new(AtomicUsize::new(0));

    let payload_for_route = payload.clone();
    let reqs_for_route = range_requests.clone();
    let upstream_listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("upstream bind");
    let upstream_port = upstream_listener.local_addr().unwrap().port();
    let upstream_app = Router::new().route(
        "/ranged.webm",
        get(move |headers: axum::http::HeaderMap| {
            let data = payload_for_route.clone();
            let counter = reqs_for_route.clone();
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                let total = data.len() as u64;
                let range_hdr = headers
                    .get(axum::http::header::RANGE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                let parsed = parse_byte_range(range_hdr, total).expect("valid range");
                let slice = data[parsed.start as usize..=parsed.end as usize].to_vec();
                let cr = format!("bytes {}-{}/{}", parsed.start, parsed.end, total);
                (
                    StatusCode::PARTIAL_CONTENT,
                    [
                        ("content-type", "audio/webm".to_string()),
                        ("content-range", cr),
                        ("accept-ranges", "bytes".to_string()),
                    ],
                    slice,
                )
            }
        }),
    );
    tokio::spawn(async move {
        let _ = axum::serve(upstream_listener, upstream_app).await;
    });

    let offline_mode = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let resolve_calls = Arc::new(AtomicUsize::new(0));
    let resolver = Arc::new(ToggleOfflineResolver {
        audio_url: format!("http://127.0.0.1:{upstream_port}/ranged.webm"),
        offline_mode: offline_mode.clone(),
        resolve_calls: resolve_calls.clone(),
    });

    let mut handle = ProxyServer::start(
        cache_dir,
        files_dir,
        resolver,
        Arc::new(NoopContentOpener),
    )
    .await
    .expect("start proxy");

    let base = format!("http://127.0.0.1:{}", handle.port);
    let client = reqwest::Client::new();

    let dl_resp: serde_json::Value = client
        .post(format!("{base}/api/offline/download"))
        .json(&serde_json::json!({
            "track": {
                "identifier": "yt:range123456",
                "title": "Chunked Range Song",
                "author": "Test Artist",
                "durationMs": 240000,
                "uri": "https://music.youtube.com/watch?v=range123456",
                "source": "ytmusic"
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(dl_resp["sizeBytes"], total_len as u64);
    assert_eq!(range_requests.load(Ordering::SeqCst), 3);

    // Flip offline and verify bytes deep into chunk #3 (offset 2,000,000) match bit-for-bit!
    offline_mode.store(true, Ordering::SeqCst);
    let stream_resp = client
        .get(format!("{base}/api/audio/stream?identifier=yt:range123456"))
        .header("Range", "bytes=2000000-2000127")
        .send()
        .await
        .unwrap();
    assert_eq!(stream_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(stream_resp.headers().get("x-audio-offline").unwrap(), "1");
    let got = stream_resp.bytes().await.unwrap();
    assert_eq!(got.as_ref(), &payload[2_000_000..2_000_128]);

    handle.shutdown();
}
