use futures_util::stream::{self, StreamExt};
use reqwest::Client;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use url::Url;

pub const DEFAULT_MAX_HLS_CACHE_BYTES: u64 = 256 * 1024 * 1024; // 256 MB
const MAX_ATTEMPTS: usize = 3;
const SEGMENT_CONCURRENCY: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedPlaylist {
    Master {
        best_variant_url: String,
    },
    Media {
        init_url: Option<String>,
        segment_urls: Vec<String>,
    },
}

/// Parses an HLS m3u8 playlist (either master or media).
pub fn parse_m3u8(text: &str, base_url: &str) -> Result<ParsedPlaylist, String> {
    if text.contains("#EXT-X-STREAM-INF:") {
        let variant = pick_best_variant(text, base_url)
            .ok_or_else(|| "HLS master playlist has no variants".to_string())?;
        return Ok(ParsedPlaylist::Master {
            best_variant_url: variant,
        });
    }

    let mut init_url: Option<String> = None;
    let mut segment_urls: Vec<String> = Vec::new();

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-MAP:") {
            if init_url.is_none() {
                if let Some(uri) = extract_attribute(line, "URI") {
                    init_url = Some(resolve_url(base_url, &uri));
                }
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        segment_urls.push(resolve_url(base_url, line));
    }

    if segment_urls.is_empty() {
        return Err("HLS playlist has no segments".to_string());
    }

    Ok(ParsedPlaylist::Media {
        init_url,
        segment_urls,
    })
}

pub fn pick_best_variant(master: &str, base_url: &str) -> Option<String> {
    let mut best: Option<String> = None;
    let mut best_bw: i64 = -1;
    let mut pending_bw: i64 = -1;

    for raw in master.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-STREAM-INF:") {
            pending_bw = extract_attribute(line, "BANDWIDTH")
                .and_then(|v| v.trim().parse::<i64>().ok())
                .unwrap_or(0);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if pending_bw >= best_bw {
            best_bw = pending_bw;
            best = Some(resolve_url(base_url, line));
        }
        pending_bw = -1;
    }

    best
}

fn extract_attribute(line: &str, name: &str) -> Option<String> {
    let marker = format!("{name}=");
    let idx = line.find(&marker)?;
    let rest = &line[idx + marker.len()..];
    if let Some(stripped) = rest.strip_prefix('"') {
        let end = stripped.find('"')?;
        Some(stripped[..end].to_string())
    } else {
        let end = rest.find(',').unwrap_or(rest.len());
        Some(rest[..end].trim().to_string())
    }
}

fn resolve_url(base_url: &str, reference: &str) -> String {
    match Url::parse(base_url).and_then(|b| b.join(reference)) {
        Ok(joined) => joined.to_string(),
        Err(_) => reference.to_string(),
    }
}

fn cache_file_name(playlist_url: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(playlist_url.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("hls-{}.m4a", &digest[..20])
}

/// Downloads an HLS audio playlist and concatenates init + media segments into a single
/// seekable cached `.m4a` file.
pub async fn assemble_hls(
    client: &Client,
    cache_dir: &Path,
    playlist_url: &str,
    user_agent: &str,
    headers: &HashMap<String, String>,
    max_cache_bytes: u64,
) -> Result<PathBuf, String> {
    tokio::fs::create_dir_all(cache_dir)
        .await
        .map_err(|e| format!("Failed to create HLS cache dir: {e}"))?;

    let out_file = cache_dir.join(cache_file_name(playlist_url));
    if let Ok(meta) = tokio::fs::metadata(&out_file).await {
        if meta.len() > 0 {
            return Ok(out_file);
        }
    }

    let first_text = fetch_text(client, playlist_url, user_agent, headers).await?;
    let (media_url, media_text) = match parse_m3u8(&first_text, playlist_url)? {
        ParsedPlaylist::Master { best_variant_url } => {
            let text = fetch_text(client, &best_variant_url, user_agent, headers).await?;
            (best_variant_url, text)
        }
        ParsedPlaylist::Media { .. } => (playlist_url.to_string(), first_text),
    };

    let (init_url, segment_urls) = match parse_m3u8(&media_text, &media_url)? {
        ParsedPlaylist::Media {
            init_url,
            segment_urls,
        } => (init_url, segment_urls),
        ParsedPlaylist::Master { .. } => {
            return Err("Nested HLS master playlist is not supported".to_string());
        }
    };

    let mut all_urls = Vec::with_capacity(segment_urls.len() + usize::from(init_url.is_some()));
    if let Some(init) = init_url {
        all_urls.push(init);
    }
    all_urls.extend(segment_urls);

    let tmp_file = cache_dir.join(format!(
        "{}.{}.part",
        out_file
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("hls"),
        uuid::Uuid::new_v4()
    ));

    let ua_owned = user_agent.to_string();
    let headers_owned = headers.clone();

    // Bounded concurrent segment downloads while preserving exact playlist order.
    let mut fetched = stream::iter(all_urls.into_iter().map(|seg_url| {
        let client = client.clone();
        let ua = ua_owned.clone();
        let hdrs = headers_owned.clone();
        async move { fetch_bytes(&client, &seg_url, &ua, &hdrs).await }
    }))
    .buffered(SEGMENT_CONCURRENCY);

    let write_res: Result<(), String> = async {
        let mut file = tokio::fs::File::create(&tmp_file)
            .await
            .map_err(|e| format!("Could not create temp HLS file: {e}"))?;
        while let Some(chunk_res) = fetched.next().await {
            let data = chunk_res?;
            file.write_all(&data)
                .await
                .map_err(|e| format!("Could not write HLS segment: {e}"))?;
        }
        file.flush()
            .await
            .map_err(|e| format!("Could not flush HLS file: {e}"))?;
        Ok(())
    }
    .await;

    if let Err(err) = write_res {
        let _ = tokio::fs::remove_file(&tmp_file).await;
        return Err(err);
    }

    if let Err(e) = tokio::fs::rename(&tmp_file, &out_file).await {
        let _ = tokio::fs::remove_file(&tmp_file).await;
        return Err(format!("Could not finalize assembled HLS stream: {e}"));
    }

    let _ = evict_lru_cache(cache_dir, max_cache_bytes).await;
    Ok(out_file)
}

async fn fetch_text(
    client: &Client,
    url: &str,
    user_agent: &str,
    headers: &HashMap<String, String>,
) -> Result<String, String> {
    let bytes = fetch_bytes(client, url, user_agent, headers).await?;
    String::from_utf8(bytes).map_err(|e| format!("Invalid UTF-8 in HLS playlist: {e}"))
}

async fn fetch_bytes(
    client: &Client,
    url: &str,
    user_agent: &str,
    headers: &HashMap<String, String>,
) -> Result<Vec<u8>, String> {
    let mut last_err = String::from("HLS request failed");

    for attempt in 0..MAX_ATTEMPTS {
        let mut req = client
            .get(url)
            .header("User-Agent", user_agent)
            .header("Accept", "*/*");
        for (k, v) in headers {
            if !k.eq_ignore_ascii_case("user-agent") {
                req = req.header(k.as_str(), v.as_str());
            }
        }

        match req.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if (200..300).contains(&status) {
                    match resp.bytes().await {
                        Ok(b) => return Ok(b.to_vec()),
                        Err(e) => last_err = format!("HLS read error: {e}"),
                    }
                } else {
                    last_err = format!("HLS request HTTP {status}");
                    if status != 403 && status != 410 && status != 429 && status < 500 {
                        break;
                    }
                }
            }
            Err(e) => {
                last_err = format!("HLS network error: {e}");
            }
        }

        tokio::time::sleep(Duration::from_millis(200 * (attempt as u64 + 1))).await;
    }

    Err(last_err)
}

/// Scans `cache_dir` for `hls-*.m4a` files and returns `(entry_count, total_bytes)`.
pub fn measure_hls_cache(cache_dir: &Path) -> (usize, u64) {
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return (0, 0);
    };
    let mut count = 0usize;
    let mut total = 0u64;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("hls-") && name.ends_with(".m4a") {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    count += 1;
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }
    (count, total)
}

/// Evicts oldest `hls-*.m4a` files when cache exceeds `max_bytes`.
async fn evict_lru_cache(cache_dir: &Path, max_bytes: u64) -> Result<(), std::io::Error> {
    if max_bytes == 0 {
        return Ok(());
    }
    let dir = cache_dir.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
        let mut total = 0u64;
        for entry in std::fs::read_dir(&dir)?.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("hls-") && name.ends_with(".m4a") {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        let len = meta.len();
                        let mtime = meta
                            .modified()
                            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                        total = total.saturating_add(len);
                        files.push((entry.path(), len, mtime));
                    }
                }
            }
        }
        if total <= max_bytes {
            return Ok(());
        }
        // Oldest first
        files.sort_by_key(|(_, _, mtime)| *mtime);
        for (path, len, _) in files {
            if total <= max_bytes {
                break;
            }
            if std::fs::remove_file(&path).is_ok() {
                total = total.saturating_sub(len);
            }
        }
        Ok(())
    })
    .await
    .unwrap_or(Ok(()))
}
