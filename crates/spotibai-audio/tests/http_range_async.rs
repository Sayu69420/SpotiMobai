use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use spotibai_audio::decoder::{spawn_decoder_async, DECK_RING_SAMPLES};
use spotibai_audio::source_reader::{BufferedFileSource, HttpRangeSource};

fn generate_test_wav(sample_rate: u32, frames: u32) -> Vec<u8> {
    let data_len = frames * 4;
    let mut wav = Vec::with_capacity(44 + data_len as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&2u16.to_le_bytes()); // stereo
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 4).to_le_bytes());
    wav.extend_from_slice(&4u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    for i in 0..frames {
        let s = ((2.0 * std::f32::consts::PI * 440.0 * i as f32 / sample_rate as f32).sin() * 12000.0) as i16;
        wav.extend_from_slice(&s.to_le_bytes());
        wav.extend_from_slice(&s.to_le_bytes());
    }
    wav
}

async fn spawn_range_wav_server(wav: Arc<Vec<u8>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { break };
            let data = wav.clone();
            tokio::spawn(async move {
                let mut req_buf = vec![0u8; 4096];
                let n = match sock.read(&mut req_buf).await {
                    Ok(n) if n > 0 => n,
                    _ => return,
                };
                let req = String::from_utf8_lossy(&req_buf[..n]);
                let total = data.len();
                let mut start = 0usize;
                let mut end = total - 1;
                let mut is_range = false;
                for line in req.lines() {
                    if let Some(rest) = line.strip_prefix("Range: bytes=").or_else(|| line.strip_prefix("range: bytes=")) {
                        is_range = true;
                        let mut parts = rest.trim().split('-');
                        if let Some(s) = parts.next().and_then(|v| v.parse::<usize>().ok()) {
                            start = s.min(total - 1);
                        }
                        if let Some(e) = parts.next().and_then(|v| v.parse::<usize>().ok()) {
                            end = e.min(total - 1);
                        }
                    }
                }
                let body = &data[start..=end];
                let header = if is_range {
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                    )
                };
                let _ = sock.write_all(header.as_bytes()).await;
                let _ = sock.write_all(body).await;
                let _ = sock.shutdown().await;
            });
        }
    });
    format!("http://127.0.0.1:{}/track.wav", addr.port())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_range_source_probing_inside_tokio_runtime_does_not_panic() {
    let wav = Arc::new(generate_test_wav(48_000, 9_600)); // 200 ms stereo 48 kHz
    let total_len = wav.len() as u64;
    let url = spawn_range_wav_server(wav).await;
    let handle = tokio::runtime::Handle::current();
    let http = reqwest::Client::new();

    for start_pos_ms in [0u64, 25u64] {
        let cancel = Arc::new(AtomicBool::new(false));
        let src = Box::new(HttpRangeSource::new(
            handle.clone(),
            http.clone(),
            url.clone(),
            HashMap::new(),
            Some(total_len),
            cancel.clone(),
        ));
        let (prod, mut cons) = rtrb::RingBuffer::<f32>::new(DECK_RING_SAMPLES);
        let (mut dec, info) = spawn_decoder_async(
            src,
            Some("audio/wav".into()),
            Some("wav".into()),
            start_pos_ms,
            prod,
            cancel,
        )
        .await
        .expect("spawn_decoder_async with HttpRangeSource must succeed inside Tokio runtime");

        assert_eq!(info.sample_rate, 48_000);
        assert_eq!(info.channels, 2);
        assert_eq!(info.duration_ms, 200);

        tokio::time::sleep(Duration::from_millis(60)).await;
        let mut out = vec![0.0f32; 2048];
        let (slice, _) = cons.pop_partial_slice(&mut out);
        assert!(!slice.is_empty(), "expected decoded PCM samples");
        assert!(slice.iter().any(|s| s.abs() > 0.05));
        dec.cancel_async().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_range_source_aborts_promptly_when_cancelled() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        if let Ok((_sock, _)) = listener.accept().await {
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    });
    let url = format!("http://127.0.0.1:{}/slow.wav", addr.port());
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_clone = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        cancel_clone.store(true, Ordering::Release);
    });

    let src = Box::new(HttpRangeSource::new(
        tokio::runtime::Handle::current(),
        reqwest::Client::new(),
        url,
        HashMap::new(),
        Some(1024 * 1024),
        cancel.clone(),
    ));
    let (prod, _cons) = rtrb::RingBuffer::<f32>::new(DECK_RING_SAMPLES);
    let t0 = std::time::Instant::now();
    let res = spawn_decoder_async(
        src,
        Some("audio/wav".into()),
        Some("wav".into()),
        0,
        prod,
        cancel,
    )
    .await;
    assert!(res.is_err());
    assert!(t0.elapsed() < Duration::from_secs(2), "cancel took too long: {:?}", t0.elapsed());
}

#[test]
fn buffered_file_source_rejects_zero_byte_file() {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    let err = BufferedFileSource::open(tmp.path());
    assert!(err.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_range_source_recovers_midstream_403_after_probe() {
    let wav = Arc::new(generate_test_wav(48_000, 9_600)); // 200 ms stereo 48 kHz
    let total_len = wav.len() as u64;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let url_v1 = format!("http://127.0.0.1:{}/v1.wav", addr.port());
    let url_v2 = format!("http://127.0.0.1:{}/v2.wav", addr.port());
    let v1_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let v1_hits_srv = v1_hits.clone();
    let v2_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let v2_hits_srv = v2_hits.clone();
    let wav_srv = wav.clone();

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { break };
            let data = wav_srv.clone();
            let v1_hits_srv = v1_hits_srv.clone();
            let v2_hits_srv = v2_hits_srv.clone();
            tokio::spawn(async move {
                let mut req_buf = vec![0u8; 4096];
                let n = match sock.read(&mut req_buf).await {
                    Ok(n) if n > 0 => n,
                    _ => return,
                };
                let req = String::from_utf8_lossy(&req_buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                if first_line.starts_with("GET /v1.wav") {
                    let hit = v1_hits_srv.fetch_add(1, Ordering::Relaxed);
                    if hit >= 1 {
                        let resp = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(resp.as_bytes()).await;
                        let _ = sock.shutdown().await;
                        return;
                    }
                } else if first_line.starts_with("GET /v2.wav") {
                    v2_hits_srv.fetch_add(1, Ordering::Relaxed);
                }
                let total = data.len();
                let mut start = 0usize;
                let mut end = total - 1;
                for line in req.lines() {
                    if let Some(rest) = line
                        .strip_prefix("Range: bytes=")
                        .or_else(|| line.strip_prefix("range: bytes="))
                    {
                        let mut parts = rest.trim().split('-');
                        if let Some(s) = parts.next().and_then(|v| v.parse::<usize>().ok()) {
                            start = s.min(total - 1);
                        }
                        if let Some(e) = parts.next().and_then(|v| v.parse::<usize>().ok()) {
                            end = e.min(total - 1);
                        }
                    }
                }
                let body = &data[start..=end];
                let header = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = sock.write_all(header.as_bytes()).await;
                let _ = sock.write_all(body).await;
                let _ = sock.shutdown().await;
            });
        }
    });

    let cancel = Arc::new(AtomicBool::new(false));
    let probe_done = Arc::new(AtomicBool::new(false));
    let refresher_url = url_v2.clone();
    let refresher_called = Arc::new(AtomicBool::new(false));
    let refresher_called_clone = refresher_called.clone();
    let refresher: spotibai_audio::source_reader::StreamRefreshFn = Arc::new(move || {
        let u = refresher_url.clone();
        refresher_called_clone.store(true, Ordering::Release);
        Box::pin(async move { Some((u, HashMap::new(), Some(total_len))) })
    });

    // Run blocking HttpRangeSource reads off the Tokio worker thread (matching spotibai-decode).
    let handle = tokio::runtime::Handle::current();
    let wav_expected = wav.clone();
    let addr_port = addr.port();
    tokio::task::spawn_blocking(move || {
        use std::io::{Read, Seek, SeekFrom};
        let mut src = HttpRangeSource::new(
            handle.clone(),
            reqwest::Client::new(),
            url_v1,
            HashMap::new(),
            Some(total_len),
            cancel,
        )
        .with_midstream_refresh(probe_done.clone(), refresher);
        let mut head = [0u8; 44];
        src.read_exact(&mut head).unwrap();
        assert_eq!(&head, &wav_expected[..44]);

        probe_done.store(true, Ordering::Release);
        let mut src2 = HttpRangeSource::new(
            handle,
            reqwest::Client::new(),
            format!("http://127.0.0.1:{addr_port}/v1.wav"),
            HashMap::new(),
            Some(total_len),
            Arc::new(AtomicBool::new(false)),
        )
        .with_midstream_refresh(
            probe_done,
            Arc::new(move || {
                let u = url_v2.clone();
                Box::pin(async move { Some((u, HashMap::new(), Some(total_len))) })
            }),
        );
        src2.seek(SeekFrom::Start(44)).unwrap();
        let mut pcm = [0u8; 16];
        src2.read_exact(&mut pcm)
            .expect("midstream 403 should refresh to v2.wav");
        assert_eq!(&pcm, &wav_expected[44..60]);
    })
    .await
    .unwrap();
    assert!(v2_hits.load(Ordering::Relaxed) >= 1);
    let _ = refresher_called;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "live network test against YouTube"]
async fn live_youtube_recovers_from_poisoned_visitor_data_and_probes() {
    let tmp = tempfile::tempdir().unwrap();
    if let Some(appdata) = std::env::var_os("APPDATA") {
        let real_vd_path = std::path::PathBuf::from(appdata)
            .join("Spotibai")
            .join("cache")
            .join("innertube")
            .join("visitor-data.json");
        if real_vd_path.is_file() {
            let dest_dir = tmp.path().join("cache").join("innertube");
            std::fs::create_dir_all(&dest_dir).unwrap();
            std::fs::copy(&real_vd_path, dest_dir.join("visitor-data.json")).unwrap();
        }
    }
    let db_path = tmp.path().join("spotibai.db");
    let (db, _) = spotibai_db::Database::open(&db_path, tmp.path().to_str().unwrap()).unwrap();
    let sources = spotibai_sources::SourceService::new(
        db.clone(),
        tmp.path().to_path_buf(),
        tmp.path().to_path_buf(),
        None,
        Some(1),
    );
    let coord = spotibai_audio::PlaybackCoordinator::new(
        tokio::runtime::Handle::current(),
        db,
        sources,
    );
    let track = spotibai_core::Track {
        queue_item_id: Some("live-q1".into()),
        encoded: String::new(),
        identifier: "yt:kJQP7kiw5Fk".into(),
        title: "Despacito".into(),
        author: "Luis Fonsi".into(),
        duration_ms: 281_521.0,
        is_stream: false,
        is_seekable: true,
        uri: Some("https://www.youtube.com/watch?v=kJQP7kiw5Fk".into()),
        artwork_url: None,
        source: spotibai_core::SearchSource::Ytmusic,
        isrc: None,
        album: None,
        artist_browse_id: None,
        local_path: None,
        requester: None,
        loudness_db: None,
        replay_gain_db: None,
    };
    coord
        .prebuffer_next(track, "live-q1".into(), None)
        .await
        .expect("live YouTube track should recover from poisoned visitor_data and probe cleanly");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn coordinator_probe_403_invalidates_and_recovers() {
    let wav = Arc::new(generate_test_wav(48_000, 9_600)); // 200 ms stereo 48 kHz
    let total_len = wav.len();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let base_srv = base.clone();
    let player_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let player_calls_srv = player_calls.clone();
    let v1_data_403s = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let v1_data_403s_srv = v1_data_403s.clone();
    let wav_srv = wav.clone();

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { break };
            let base_srv = base_srv.clone();
            let player_calls_srv = player_calls_srv.clone();
            let v1_data_403s_srv = v1_data_403s_srv.clone();
            let data = wav_srv.clone();
            tokio::spawn(async move {
                let mut buf = Vec::with_capacity(2048);
                let mut tmp = [0u8; 1024];
                let mut hdr_end = None;
                let mut clen = 0usize;
                loop {
                    match sock.read(&mut tmp).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&tmp[..n]);
                            if hdr_end.is_none() {
                                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                    let end = pos + 4;
                                    hdr_end = Some(end);
                                    let h = String::from_utf8_lossy(&buf[..end]);
                                    for line in h.lines() {
                                        if let Some((k, v)) = line.split_once(':') {
                                            if k.trim().eq_ignore_ascii_case("content-length") {
                                                clen = v.trim().parse().unwrap_or(0);
                                            }
                                        }
                                    }
                                }
                            }
                            if let Some(end) = hdr_end {
                                if buf.len() >= end + clen {
                                    break;
                                }
                            }
                        }
                    }
                }
                let req = String::from_utf8_lossy(&buf);
                let first_line = req.lines().next().unwrap_or("");
                if first_line.starts_with("GET /sw.js_data") {
                    let arr = serde_json::json!([[[], [], [[["", "", "", "", "", "", "", "", "", "", "", "", "", "VD_TEST"]]]]]);
                    let body = format!(")]}}'\n{arr}");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                } else if first_line.starts_with("POST /youtubei/v1/player") {
                    let call_idx = player_calls_srv.fetch_add(1, Ordering::Relaxed);
                    let stream_path = if call_idx == 0 { "/stream/v1.wav" } else { "/stream/v2.wav" };
                    let json = serde_json::json!({
                        "playabilityStatus": { "status": "OK" },
                        "streamingData": {
                            "adaptiveFormats": [{
                                "itag": 140,
                                "mimeType": "audio/wav",
                                "bitrate": 128000,
                                "contentLength": total_len.to_string(),
                                "url": format!("{base_srv}{stream_path}")
                            }]
                        }
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
                        json.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                } else if first_line.starts_with("GET /stream/v1.wav") {
                    let req_lower = req.to_ascii_lowercase();
                    let is_tail_probe = req_lower.contains(&format!("bytes={}-{}", total_len - 1, total_len - 1));
                    if is_tail_probe {
                        let body = &data[total_len - 1..total_len];
                        let header = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/wav\r\nContent-Range: bytes {}-{}/{total_len}\r\nContent-Length: 1\r\nConnection: close\r\n\r\n",
                            total_len - 1,
                            total_len - 1
                        );
                        let _ = sock.write_all(header.as_bytes()).await;
                        let _ = sock.write_all(body).await;
                    } else {
                        v1_data_403s_srv.fetch_add(1, Ordering::Relaxed);
                        let _ = sock.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    }
                } else if first_line.starts_with("GET /stream/v2.wav") {
                    let mut start = 0usize;
                    let mut end = total_len - 1;
                    for line in req.lines() {
                        if let Some(rest) = line
                            .strip_prefix("Range: bytes=")
                            .or_else(|| line.strip_prefix("range: bytes="))
                        {
                            let mut parts = rest.trim().split('-');
                            if let Some(s) = parts.next().and_then(|v| v.parse::<usize>().ok()) {
                                start = s.min(total_len - 1);
                            }
                            if let Some(e) = parts.next().and_then(|v| v.parse::<usize>().ok()) {
                                end = e.min(total_len - 1);
                            }
                        }
                    }
                    let body = &data[start..=end];
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total_len}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = sock.write_all(header.as_bytes()).await;
                    let _ = sock.write_all(body).await;
                } else {
                    let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                }
                let _ = sock.shutdown().await;
            });
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("spotibai.db");
    let (db, _) = spotibai_db::Database::open(&db_path, tmp.path().to_str().unwrap()).unwrap();
    let mut sources = spotibai_sources::SourceService::new(
        db.clone(),
        tmp.path().to_path_buf(),
        tmp.path().to_path_buf(),
        None,
        Some(1),
    );
    sources.youtube =
        spotibai_sources::YoutubeProvider::new(sources.http.clone(), tmp.path().to_path_buf())
            .with_api_base(base);

    let coord = spotibai_audio::PlaybackCoordinator::new(
        tokio::runtime::Handle::current(),
        db,
        sources,
    );
    let track = spotibai_core::Track {
        queue_item_id: Some("q1".into()),
        encoded: String::new(),
        identifier: "yt:TEST403RECV".into(),
        title: "Probe 403 Recovery".into(),
        author: "Tester".into(),
        duration_ms: 200.0,
        is_stream: false,
        is_seekable: true,
        uri: Some("https://www.youtube.com/watch?v=TEST403RECV".into()),
        artwork_url: None,
        source: spotibai_core::SearchSource::Ytmusic,
        isrc: None,
        album: None,
        artist_browse_id: None,
        local_path: None,
        requester: None,
        loudness_db: None,
        replay_gain_db: None,
    };

    coord
        .prebuffer_next(track, "q1".into(), None)
        .await
        .expect("coordinator should invalidate 403 stream and recover via fresh resolve");

    assert!(v1_data_403s.load(Ordering::Relaxed) >= 1, "first stream must have triggered 403 during probe");
    assert!(player_calls.load(Ordering::Relaxed) >= 2, "must have re-resolved after invalidation");
}
