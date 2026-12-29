use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;
use reqwest::Client;

pub const CHROME_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub const VISIONOS_UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

/// Shared IPv4-first HTTP/2 pooled client matching Node's `dns.setDefaultResultOrder('ipv4first')`
/// so YouTube InnerTube IP-signed `googlevideo.com` URLs never fail with HTTP 403 over IPv6.
pub fn build_ipv4_http_client(timeout: Duration) -> Client {
    Client::builder()
        .local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
        .pool_max_idle_per_host(4)
        .pool_idle_timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout)
        .tcp_nodelay(true)
        .user_agent(CHROME_UA)
        .build()
        .unwrap_or_else(|_| Client::new())
}

/// Issues a lightweight 1-byte HTTP Range probe (at EOF when `content_length > 1`)
/// to detect both immediate HTTP 403/410/404 and YouTube's 1-MiB A/B cap (`fexp=52227522`)
/// before handing the URL to Symphonia or caching it.
///
/// Transport errors and non-403/404/410 responses return `Ok(())` so transient network
/// issues aren't misdiagnosed as poisoned `visitor_data`.
pub async fn probe_stream_range_access(
    http: &Client,
    url: &str,
    headers: &HashMap<String, String>,
    content_length: Option<u64>,
) -> Result<(), u16> {
    let offset = content_length
        .filter(|&len| len > 1)
        .map(|len| len - 1)
        .unwrap_or(0);
    let mut req = http
        .get(url)
        .timeout(Duration::from_secs(3))
        .header("Range", format!("bytes={offset}-{offset}"));
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "range" | "host" | "content-length" | "accept-encoding"
        ) {
            continue;
        }
        req = req.header(k, v);
    }
    match req.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if matches!(status, 200 | 206 | 416) {
                if status == 206 && resp.content_length().is_some_and(|l| l <= 64) {
                    let _ = resp.bytes().await;
                }
                Ok(())
            } else if matches!(status, 403 | 410 | 404) {
                Err(status)
            } else {
                Ok(())
            }
        }
        Err(_) => Ok(()),
    }
}
