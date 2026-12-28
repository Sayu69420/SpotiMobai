use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const DEFAULT_USER_AGENT: &str =
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";

pub const EXPOSE_HEADERS: &str =
    "Content-Length, Content-Range, Accept-Ranges, X-Audio-Codec, X-Audio-Bitrate, \
     X-Audio-Sample-Rate, X-Audio-Itag, X-Audio-Loudness-Db, X-Audio-Offline";

fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_audio_content_type<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    match opt {
        Some(s) if !s.trim().is_empty() => Ok(s),
        _ => Ok(default_audio_content_type()),
    }
}

fn deserialize_get_method<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    match opt {
        Some(s) if !s.trim().is_empty() => Ok(s),
        _ => Ok(default_get_method()),
    }
}

fn deserialize_opt_i64<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<serde_json::Number>::deserialize(deserializer)?;
    Ok(opt.and_then(|n| {
        n.as_i64()
            .or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f.round() as i64))
    }))
}

fn deserialize_opt_u64<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<serde_json::Number>::deserialize(deserializer)?;
    Ok(opt.and_then(|n| {
        n.as_u64().or_else(|| {
            n.as_f64()
                .filter(|f| f.is_finite() && *f >= 0.0)
                .map(|f| f.round() as u64)
        })
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedStream {
    pub url: String,
    #[serde(default)]
    pub user_agent: Option<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub headers: HashMap<String, String>,
    #[serde(
        default = "default_audio_content_type",
        deserialize_with = "deserialize_audio_content_type"
    )]
    pub content_type: String,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_i64")]
    pub bitrate_kbps: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_opt_i64")]
    pub sample_rate: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_opt_i64")]
    pub itag: Option<i64>,
    #[serde(default)]
    pub loudness_db: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub content_length: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub is_hls: bool,
    #[serde(default)]
    pub source_provider: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub expires_at: Option<u64>,
}

fn default_audio_content_type() -> String {
    "audio/webm".to_string()
}

impl ResolvedStream {
    pub fn effective_user_agent(&self) -> &str {
        match self.user_agent.as_deref() {
            Some(ua) if !ua.trim().is_empty() => ua,
            _ => DEFAULT_USER_AGENT,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolveError {
    pub code: String,
    pub message: String,
}

impl ResolveError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ResolveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ResolveError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FetchProxyRequest {
    pub url: String,
    #[serde(
        default = "default_get_method",
        deserialize_with = "deserialize_get_method"
    )]
    pub method: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
}

fn default_get_method() -> String {
    "GET".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchProxyResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveBgMeta {
    pub file_name: String,
    pub mime: String,
    pub media_type: String,
    pub size_bytes: u64,
    pub updated_at_ms: u64,
    pub animated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineMetrics {
    pub engine: String,
    pub version: String,
    pub port: u16,
    pub uptime_ms: u64,
    pub active_streams: u64,
    pub stream_cache_entries: usize,
    pub hls_cache_bytes: u64,
    pub hls_cache_entries: usize,
    pub live_bg_file_name: Option<String>,
    pub live_bg_bytes: u64,
    pub offline_tracks_count: usize,
    pub offline_bytes: u64,
    pub total_bytes_proxied: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
}

impl ByteRange {
    pub fn len(&self) -> u64 {
        self.end - self.start + 1
    }
}

/// Parses an RFC 7233 single byte range header (`bytes=start-end`, `bytes=start-`, or `bytes=-suffix`).
pub fn parse_byte_range(header: &str, total: u64) -> Result<ByteRange, ()> {
    if total == 0 {
        return Err(());
    }
    let trimmed = header.trim();
    let spec = trimmed
        .strip_prefix("bytes=")
        .or_else(|| trimmed.strip_prefix("BYTES="))
        .ok_or(())?
        .trim();

    // Only single range is supported; take first range if comma-separated? Reject invalid multi-range.
    if spec.contains(',') {
        return Err(());
    }

    let (start_str, end_str) = spec.split_once('-').ok_or(())?;
    let start_str = start_str.trim();
    let end_str = end_str.trim();

    if start_str.is_empty() && end_str.is_empty() {
        return Err(());
    }

    if start_str.is_empty() {
        // Suffix range: bytes=-N
        let suffix: u64 = end_str.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let start = total.saturating_sub(suffix);
        return Ok(ByteRange {
            start,
            end: total - 1,
        });
    }

    let start: u64 = start_str.parse().map_err(|_| ())?;
    if start >= total {
        return Err(());
    }

    let end = if end_str.is_empty() {
        total - 1
    } else {
        let parsed_end: u64 = end_str.parse().map_err(|_| ())?;
        parsed_end.min(total - 1)
    };

    if start > end {
        return Err(());
    }

    Ok(ByteRange { start, end })
}

pub fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
