use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use futures_util::stream::{self, StreamExt};
use reqwest::Client;
use sha1::{Digest, Sha1};
use url::Url;
use crate::error::{SourceError, SourceResult};
use crate::http::CHROME_UA;

const MAX_RAM_BYTES: usize = 4 * 1024 * 1024; // Spill tracks > 4 MiB directly to disk temp file
const LARGE_PLAYLIST_SEGMENTS: usize = 240;
const CONCURRENCY: usize = 10;

pub enum AssembledHlsAsset {
    Memory(Arc<[u8]>),
    TempFile(PathBuf),
}

pub struct AssembledHls {
    pub asset: AssembledHlsAsset,
    pub duration_ms: Option<u64>,
    pub has_init_map: bool,
}

impl Drop for AssembledHlsAsset {
    fn drop(&mut self) {
        if let Self::TempFile(path) = self {
            let _ = fs::remove_file(path);
        }
    }
}

#[derive(Clone)]
pub struct HlsAssembler {
    http: Client,
    temp_dir: PathBuf,
}

impl HlsAssembler {
    pub fn new(http: Client, temp_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&temp_dir);
        Self { http, temp_dir }
    }

    pub async fn assemble(&self, playlist_url: &str) -> SourceResult<AssembledHlsAsset> {
        Ok(self.assemble_with_meta(playlist_url).await?.asset)
    }

    pub async fn assemble_with_meta(&self, playlist_url: &str) -> SourceResult<AssembledHls> {
        let mut target_url = playlist_url.to_string();
        let mut text = self.fetch_text(&target_url).await?;

        // Master playlist: select highest BANDWIDTH variant
        if text.contains("#EXT-X-STREAM-INF") {
            if let Some(best_variant) = pick_highest_bandwidth_variant(&text, &target_url) {
                target_url = best_variant;
                text = self.fetch_text(&target_url).await?;
            }
        }

        let init_url = parse_ext_x_map(&text, &target_url);
        let has_init_map = init_url.is_some();
        let duration_ms = parse_total_duration_ms(&text);
        let seg_urls = parse_media_segments(&text, &target_url);
        if seg_urls.is_empty() {
            return Err(SourceError::NoStream("HLS playlist had no media segments".into()));
        }
        let neutralize_sidx = has_init_map && seg_urls.len() > 1;

        let mut all_urls = Vec::with_capacity(seg_urls.len() + usize::from(has_init_map));
        if let Some(i) = init_url {
            all_urls.push(i);
        }
        all_urls.extend(seg_urls);

        // Long mixes stream directly to disk (zero RAM spike)
        if all_urls.len() > LARGE_PLAYLIST_SEGMENTS {
            let asset = self
                .assemble_to_file(playlist_url, &all_urls, neutralize_sidx)
                .await?;
            return Ok(AssembledHls {
                asset,
                duration_ms,
                has_init_map,
            });
        }

        // Parallel fetch with 1 retry (403/410 fail fast so caller escalates to yt-dlp)
        let client = self.http.clone();
        let chunks: Vec<SourceResult<Vec<u8>>> = stream::iter(all_urls.clone().into_iter())
            .map(|u| {
                let c = client.clone();
                async move { fetch_segment_with_retry(&c, &u).await }
            })
            .buffered(CONCURRENCY)
            .collect()
            .await;

        let mut total_bytes = 0usize;
        let mut ok_chunks = Vec::with_capacity(chunks.len());
        for (idx, ch) in chunks.into_iter().enumerate() {
            let mut b = ch?;
            if neutralize_sidx && idx >= 1 {
                neutralize_top_level_sidx(&mut b);
            }
            total_bytes += b.len();
            ok_chunks.push(b);
        }

        if total_bytes > MAX_RAM_BYTES {
            let out_path = self.make_temp_path(playlist_url);
            let mut f = File::create(&out_path)?;
            for b in ok_chunks {
                f.write_all(&b)?;
            }
            f.flush()?;
            return Ok(AssembledHls {
                asset: AssembledHlsAsset::TempFile(out_path),
                duration_ms,
                has_init_map,
            });
        }

        let mut combined = Vec::with_capacity(total_bytes);
        for b in ok_chunks {
            combined.extend_from_slice(&b);
        }
        Ok(AssembledHls {
            asset: AssembledHlsAsset::Memory(Arc::from(combined)),
            duration_ms,
            has_init_map,
        })
    }

    async fn assemble_to_file(
        &self,
        key: &str,
        urls: &[String],
        neutralize_sidx: bool,
    ) -> SourceResult<AssembledHlsAsset> {
        let out_path = self.make_temp_path(key);
        let mut file = File::create(&out_path)?;
        let mut global_idx = 0usize;
        for batch in urls.chunks(8) {
            let client = self.http.clone();
            let results: Vec<SourceResult<Vec<u8>>> = stream::iter(batch.iter().cloned())
                .map(|u| {
                    let c = client.clone();
                    async move { fetch_segment_with_retry(&c, &u).await }
                })
                .buffered(8)
                .collect()
                .await;
            for r in results {
                let cur_idx = global_idx;
                global_idx += 1;
                match r {
                    Ok(mut bytes) => {
                        if neutralize_sidx && cur_idx >= 1 {
                            neutralize_top_level_sidx(&mut bytes);
                        }
                        file.write_all(&bytes)?;
                    }
                    Err(e) => {
                        drop(file);
                        let _ = fs::remove_file(&out_path);
                        return Err(e);
                    }
                }
            }
        }
        file.flush()?;
        Ok(AssembledHlsAsset::TempFile(out_path))
    }

    fn make_temp_path(&self, key: &str) -> PathBuf {
        let hash = hex::encode(Sha1::digest(key.as_bytes()));
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        self.temp_dir.join(format!("hls-{}-{ts}.m4a", &hash[..16]))
    }

    async fn fetch_text(&self, url: &str) -> SourceResult<String> {
        let resp = self
            .http
            .get(url)
            .header("User-Agent", CHROME_UA)
            .timeout(Duration::from_secs(12))
            .send()
            .await?;
        let status = resp.status();
        if !status.is_success() {
            return Err(SourceError::HttpStatus {
                status: status.as_u16(),
                message: format!("HLS playlist HTTP {}", status.as_u16()),
            });
        }
        Ok(resp.text().await?)
    }
}

async fn fetch_segment_with_retry(http: &Client, url: &str) -> SourceResult<Vec<u8>> {
    for attempt in 0..2 {
        let resp = http
            .get(url)
            .header("User-Agent", CHROME_UA)
            .timeout(Duration::from_secs(12))
            .send()
            .await;
        match resp {
            Ok(r) => {
                let code = r.status().as_u16();
                if matches!(code, 403 | 410) {
                    return Err(SourceError::HttpStatus {
                        status: code,
                        message: format!("HLS segment expired/forbidden ({code})"),
                    });
                }
                if r.status().is_success() {
                    return Ok(r.bytes().await?.to_vec());
                }
                if attempt == 1 {
                    return Err(SourceError::HttpStatus {
                        status: code,
                        message: format!("HLS segment failed HTTP {code}"),
                    });
                }
            }
            Err(e) => {
                if attempt == 1 {
                    return Err(e.into());
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    unreachable!()
}

fn resolve_rel(base: &str, rel: &str) -> String {
    if rel.starts_with("http://") || rel.starts_with("https://") {
        return rel.to_string();
    }
    Url::parse(base)
        .and_then(|b| b.join(rel))
        .map(|u| u.to_string())
        .unwrap_or_else(|_| rel.to_string())
}

fn pick_highest_bandwidth_variant(m3u8: &str, base: &str) -> Option<String> {
    let mut best: Option<(u64, String)> = None;
    let lines: Vec<&str> = m3u8.lines().map(str::trim).collect();
    for i in 0..lines.len() {
        if let Some(rest) = lines[i].strip_prefix("#EXT-X-STREAM-INF:") {
            let bw = rest
                .split(',')
                .find_map(|p| p.trim().strip_prefix("BANDWIDTH="))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            if let Some(next) = lines.get(i + 1) {
                if !next.is_empty() && !next.starts_with('#') {
                    let resolved = resolve_rel(base, next);
                    if best.as_ref().is_none_or(|(b, _)| bw >= *b) {
                        best = Some((bw, resolved));
                    }
                }
            }
        }
    }
    best.map(|(_, u)| u)
}

fn parse_ext_x_map(m3u8: &str, base: &str) -> Option<String> {
    for line in m3u8.lines() {
        if let Some(rest) = line.trim().strip_prefix("#EXT-X-MAP:") {
            if let Some(start) = rest.find("URI=\"") {
                let tail = &rest[start + 5..];
                if let Some(end) = tail.find('"') {
                    return Some(resolve_rel(base, &tail[..end]));
                }
            }
        }
    }
    None
}

fn parse_media_segments(m3u8: &str, base: &str) -> Vec<String> {
    m3u8.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| resolve_rel(base, l))
        .collect()
}

fn parse_total_duration_ms(m3u8: &str) -> Option<u64> {
    let mut total_sec = 0.0f64;
    for line in m3u8.lines() {
        if let Some(rest) = line.trim().strip_prefix("#EXTINF:") {
            let num = rest.split(',').next().unwrap_or("").trim();
            if let Ok(sec) = num.parse::<f64>() {
                if sec.is_finite() && sec > 0.0 {
                    total_sec += sec;
                }
            }
        }
    }
    if total_sec > 0.0 {
        Some((total_sec * 1000.0).round() as u64)
    } else {
        None
    }
}

/// Rewrites top-level `sidx` boxes in an fMP4 media segment to `free` in-place (preserving exact
/// byte length and all `moof`/`mdat` offsets) so concatenated multi-segment HLS tracks are not
/// truncated to segment 0's single-segment `sidx` duration by `symphonia-format-isomp4`.
pub fn neutralize_top_level_sidx(buf: &mut [u8]) {
    let mut off = 0usize;
    while off + 8 <= buf.len() {
        let size32 = u32::from_be_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]);
        let box_len: usize = if size32 == 1 {
            if off + 16 > buf.len() {
                break;
            }
            let size64 = u64::from_be_bytes([
                buf[off + 8],
                buf[off + 9],
                buf[off + 10],
                buf[off + 11],
                buf[off + 12],
                buf[off + 13],
                buf[off + 14],
                buf[off + 15],
            ]);
            match usize::try_from(size64) {
                Ok(n) if n >= 16 => n,
                _ => break,
            }
        } else if size32 == 0 {
            buf.len() - off
        } else {
            size32 as usize
        };

        if box_len < 8 || off.checked_add(box_len).is_none_or(|end| end > buf.len()) {
            break;
        }
        if &buf[off + 4..off + 8] == b"sidx" {
            buf[off + 4..off + 8].copy_from_slice(b"free");
        }
        off += box_len;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_box(fourcc: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let len = (8 + payload.len()) as u32;
        let mut out = Vec::with_capacity(len as usize);
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(fourcc);
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn parse_total_duration_ms_sums_extinf_segments() {
        let mut m3u8 = String::from("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI=\"init.mp4\"\n");
        for i in 0..15 {
            m3u8.push_str("#EXTINF:10.0078,\n");
            m3u8.push_str(&format!("data{i:03}.m4s\n"));
        }
        m3u8.push_str("#EXTINF:2.925,\ndata015.m4s\n#EXT-X-ENDLIST\n");
        assert_eq!(parse_total_duration_ms(&m3u8), Some(153_042));
        assert_eq!(parse_total_duration_ms("#EXTM3U\n#EXT-X-ENDLIST\n"), None);
    }

    #[test]
    fn neutralize_top_level_sidx_preserves_length_and_moof_offsets() {
        let styp = make_box(b"styp", b"msdh\x00\x00\x00\x00msdhmsix");
        let sidx = make_box(b"sidx", &[0u8; 44]);
        let moof = make_box(b"moof", &[1u8; 32]);
        let mdat = make_box(b"mdat", &[2u8; 64]);

        let mut seg = Vec::new();
        seg.extend_from_slice(&styp);
        let sidx_off = seg.len();
        seg.extend_from_slice(&sidx);
        let moof_off = seg.len();
        seg.extend_from_slice(&moof);
        let mdat_off = seg.len();
        seg.extend_from_slice(&mdat);
        let orig_len = seg.len();

        neutralize_top_level_sidx(&mut seg);

        assert_eq!(seg.len(), orig_len);
        assert_eq!(&seg[4..8], b"styp");
        assert_eq!(&seg[sidx_off + 4..sidx_off + 8], b"free");
        assert_eq!(&seg[moof_off + 4..moof_off + 8], b"moof");
        assert_eq!(&seg[mdat_off + 4..mdat_off + 8], b"mdat");
    }
}
