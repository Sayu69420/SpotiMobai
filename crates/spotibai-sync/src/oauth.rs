use std::sync::Arc;
use std::time::Duration;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use reqwest::Client;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use uuid::Uuid;
use crate::config::FirebaseConfig;
use crate::error::{SyncError, SyncResult};

const CALLBACK_SUCCESS_HTML: &str = r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Spotibai Sign-In</title>
<style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#101012;color:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
.card{background:rgba(24,24,28,.92);border:1px solid rgba(255,255,255,.12);border-radius:20px;padding:32px 38px;text-align:center;max-width:360px}
h1{font-size:20px;margin:0 0 8px}p{font-size:13px;color:#98989f;margin:0}
</style></head>
<body><div class="card"><h1>Signed in to Spotibai</h1><p>You may close this tab and return to the app.</p></div></body></html>"#;

const CALLBACK_ERROR_HTML: &str = r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Spotibai Sign-In</title>
<style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#101012;color:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
.card{background:rgba(24,24,28,.92);border:1px solid rgba(244,63,94,.3);border-radius:20px;padding:32px 38px;text-align:center;max-width:360px}
h1{font-size:20px;margin:0 0 8px;color:#fda4af}p{font-size:13px;color:#98989f;margin:0}
</style></head>
<body><div class="card"><h1>Sign-in failed</h1><p>Please close this tab and try again from Spotibai.</p></div></body></html>"#;

pub struct PkcePair {
    pub verifier: String,
    pub challenge: String,
}

pub fn generate_pkce_pair() -> PkcePair {
    let verifier = format!(
        "{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let digest = Sha256::digest(verifier.as_bytes());
    let challenge = URL_SAFE_NO_PAD.encode(digest);
    PkcePair { verifier, challenge }
}

pub fn generate_oauth_state() -> String {
    URL_SAFE_NO_PAD.encode(Uuid::new_v4().as_bytes())
}

pub fn build_google_authorize_url(
    auth_base_url: &str,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
) -> SyncResult<String> {
    let mut url = reqwest::Url::parse(auth_base_url)
        .map_err(|e| SyncError::OAuth(format!("Invalid OAuth auth URL: {e}")))?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", "openid email profile")
        .append_pair("state", state)
        .append_pair("code_challenge", code_challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("prompt", "select_account");
    Ok(url.to_string())
}

pub fn parse_oauth_callback_request(request_line: &str) -> Option<(Option<String>, Option<String>, Option<String>)> {
    let path_and_query = request_line.split_whitespace().nth(1)?;
    let full = format!("http://127.0.0.1{path_and_query}");
    let url = reqwest::Url::parse(&full).ok()?;
    if url.path() != "/callback" {
        return None;
    }
    let mut code = None;
    let mut state = None;
    let mut error = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            _ => {}
        }
    }
    Some((code, state, error))
}

pub async fn run_google_pkce_flow<F>(
    http: &Client,
    cfg: &FirebaseConfig,
    cancel: Arc<Notify>,
    open_browser: F,
) -> SyncResult<String>
where
    F: FnOnce(&str) -> Result<(), String>,
{
    let client_id = cfg
        .google_oauth_client_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or(SyncError::GoogleOAuthNotConfigured)?;

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| SyncError::OAuth(format!("Failed to bind local OAuth listener: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| SyncError::OAuth(e.to_string()))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let state = generate_oauth_state();
    let pkce = generate_pkce_pair();
    let auth_url = build_google_authorize_url(
        &cfg.endpoints.google_oauth_auth_url,
        client_id,
        &redirect_uri,
        &state,
        &pkce.challenge,
    )?;

    open_browser(&auth_url).map_err(SyncError::OAuth)?;

    let code = tokio::select! {
        _ = cancel.notified() => return Err(SyncError::OAuthCanceled),
        _ = tokio::time::sleep(Duration::from_secs(300)) => {
            return Err(SyncError::OAuth("Google sign-in timed out after 5 minutes.".into()));
        }
        res = accept_callback(&listener, &state) => res?,
    };

    let form_body = {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        ser.append_pair("grant_type", "authorization_code")
            .append_pair("code", &code)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("client_id", client_id)
            .append_pair("code_verifier", &pkce.verifier);
        if let Some(ref secret) = cfg.google_oauth_client_secret {
            if !secret.trim().is_empty() {
                ser.append_pair("client_secret", secret.as_str());
            }
        }
        ser.finish()
    };

    let resp = http
        .post(&cfg.endpoints.google_oauth_token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form_body)
        .send()
        .await
        .map_err(|e| SyncError::Network(e.to_string()))?;
    let ok = resp.status().is_success();
    let raw: Value = resp.json().await.unwrap_or_else(|_| serde_json::json!({}));
    if !ok {
        let msg = raw["error_description"]
            .as_str()
            .or_else(|| raw["error"].as_str())
            .unwrap_or("Failed to exchange Google OAuth code.");
        return Err(SyncError::OAuth(msg.to_string()));
    }
    raw["id_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| SyncError::OAuth("Google OAuth response did not include an id_token.".into()))
}

async fn accept_callback(listener: &TcpListener, expected_state: &str) -> SyncResult<String> {
    loop {
        let (mut socket, _) = listener
            .accept()
            .await
            .map_err(|e| SyncError::OAuth(e.to_string()))?;
        let mut buf = [0u8; 4096];
        let n = socket.read(&mut buf).await.unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]);
        let first_line = req.lines().next().unwrap_or("");
        let Some((code_opt, state_opt, err_opt)) = parse_oauth_callback_request(first_line) else {
            let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = socket.write_all(resp.as_bytes()).await;
            continue;
        };

        if let Some(err) = err_opt {
            write_html(&mut socket, CALLBACK_ERROR_HTML, "400 Bad Request").await;
            return Err(SyncError::OAuth(format!("Google sign-in denied: {err}")));
        }
        if state_opt.as_deref() != Some(expected_state) {
            write_html(&mut socket, CALLBACK_ERROR_HTML, "400 Bad Request").await;
            return Err(SyncError::OAuth("OAuth CSRF state validation failed.".into()));
        }
        let Some(code) = code_opt.filter(|c| !c.is_empty()) else {
            write_html(&mut socket, CALLBACK_ERROR_HTML, "400 Bad Request").await;
            return Err(SyncError::OAuth("Missing authorization code in OAuth callback.".into()));
        };
        write_html(&mut socket, CALLBACK_SUCCESS_HTML, "200 OK").await;
        return Ok(code);
    }
}

async fn write_html(socket: &mut tokio::net::TcpStream, body: &str, status: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(resp.as_bytes()).await;
    let _ = socket.flush().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_is_s256_base64url() {
        let p = generate_pkce_pair();
        assert!(p.verifier.len() >= 43);
        let expected = URL_SAFE_NO_PAD.encode(Sha256::digest(p.verifier.as_bytes()));
        assert_eq!(p.challenge, expected);
    }

    #[test]
    fn parses_callback_query_and_ignores_favicon() {
        assert!(parse_oauth_callback_request("GET /favicon.ico HTTP/1.1").is_none());
        let parsed = parse_oauth_callback_request("GET /callback?code=abc123&state=xyz HTTP/1.1").unwrap();
        assert_eq!(parsed, (Some("abc123".into()), Some("xyz".into()), None));
    }
}
