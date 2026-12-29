use reqwest::Client;
use serde_json::Value;
use crate::config::FirebaseConfig;
use crate::error::{map_firebase_error_code, SyncError, SyncResult};

#[derive(Debug, Clone)]
pub struct AuthTokenResponse {
    pub uid: String,
    pub email: String,
    pub display_name: String,
    pub id_token: String,
    pub refresh_token: String,
    pub expires_in_secs: i64,
    pub email_verified: bool,
    pub provider: String,
}

#[derive(Debug, Clone)]
pub struct AccountLookup {
    pub uid: String,
    pub email: String,
    pub display_name: String,
    pub email_verified: bool,
}

#[derive(Clone)]
pub struct FirebaseAuthClient {
    http: Client,
    cfg: FirebaseConfig,
}

impl FirebaseAuthClient {
    pub fn new(http: Client, cfg: FirebaseConfig) -> Self {
        Self { http, cfg }
    }

    fn extract_auth_error(raw: &Value) -> String {
        raw.pointer("/error/message")
            .and_then(Value::as_str)
            .map(map_firebase_error_code)
            .unwrap_or_else(|| "Authentication failed. Please try again.".to_string())
    }

    async fn post_json(&self, url: &str, body: &Value) -> SyncResult<Value> {
        let resp = self
            .http
            .post(url)
            .json(body)
            .send()
            .await
            .map_err(|e| SyncError::Network(e.to_string()))?;
        let ok = resp.status().is_success();
        let raw: Value = resp
            .json()
            .await
            .unwrap_or_else(|_| serde_json::json!({}));
        if !ok {
            return Err(SyncError::Auth(Self::extract_auth_error(&raw)));
        }
        Ok(raw)
    }

    pub async fn register_email(
        &self,
        email: &str,
        password: &str,
        display_name: &str,
    ) -> SyncResult<AuthTokenResponse> {
        if !self.cfg.is_configured() {
            return Err(SyncError::Unconfigured);
        }
        let url = format!(
            "{}/accounts:signUp?key={}",
            self.cfg.endpoints.identity_toolkit_base.trim_end_matches('/'),
            self.cfg.api_key
        );
        let raw = self
            .post_json(
                &url,
                &serde_json::json!({
                    "email": email.trim(),
                    "password": password,
                    "returnSecureToken": true
                }),
            )
            .await?;
        let id_token = raw["idToken"].as_str().unwrap_or_default().to_string();
        let refresh_token = raw["refreshToken"].as_str().unwrap_or_default().to_string();
        let uid = raw["localId"].as_str().unwrap_or_default().to_string();
        let expires_in_secs = raw["expiresIn"]
            .as_str()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(3600);

        let clean_name = display_name.trim().chars().take(32).collect::<String>();
        if !clean_name.is_empty() && !id_token.is_empty() {
            let _ = self.update_display_name(&id_token, &clean_name).await;
        }
        // Best-effort verification email
        let _ = self.send_verification_email(&id_token).await;

        Ok(AuthTokenResponse {
            uid,
            email: raw["email"].as_str().unwrap_or(email.trim()).to_string(),
            display_name: clean_name,
            id_token,
            refresh_token,
            expires_in_secs,
            email_verified: false,
            provider: "password".to_string(),
        })
    }

    pub async fn login_email(&self, email: &str, password: &str) -> SyncResult<AuthTokenResponse> {
        if !self.cfg.is_configured() {
            return Err(SyncError::Unconfigured);
        }
        let url = format!(
            "{}/accounts:signInWithPassword?key={}",
            self.cfg.endpoints.identity_toolkit_base.trim_end_matches('/'),
            self.cfg.api_key
        );
        let raw = self
            .post_json(
                &url,
                &serde_json::json!({
                    "email": email.trim(),
                    "password": password,
                    "returnSecureToken": true
                }),
            )
            .await?;
        let id_token = raw["idToken"].as_str().unwrap_or_default().to_string();
        let refresh_token = raw["refreshToken"].as_str().unwrap_or_default().to_string();
        let uid = raw["localId"].as_str().unwrap_or_default().to_string();
        let expires_in_secs = raw["expiresIn"]
            .as_str()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(3600);
        let mut display_name = raw["displayName"].as_str().unwrap_or_default().to_string();
        let mut email_verified = false;
        if let Ok(info) = self.lookup_account(&id_token).await {
            if !info.display_name.is_empty() {
                display_name = info.display_name;
            }
            email_verified = info.email_verified;
        }
        Ok(AuthTokenResponse {
            uid,
            email: raw["email"].as_str().unwrap_or(email.trim()).to_string(),
            display_name,
            id_token,
            refresh_token,
            expires_in_secs,
            email_verified,
            provider: "password".to_string(),
        })
    }

    pub async fn sign_in_with_google_id_token(&self, google_id_token: &str) -> SyncResult<AuthTokenResponse> {
        if !self.cfg.is_configured() {
            return Err(SyncError::Unconfigured);
        }
        let url = format!(
            "{}/accounts:signInWithIdp?key={}",
            self.cfg.endpoints.identity_toolkit_base.trim_end_matches('/'),
            self.cfg.api_key
        );
        let post_body = format!("id_token={google_id_token}&providerId=google.com");
        let raw = self
            .post_json(
                &url,
                &serde_json::json!({
                    "postBody": post_body,
                    "requestUri": "http://localhost",
                    "returnIdpCredential": true,
                    "returnSecureToken": true
                }),
            )
            .await?;
        let id_token = raw["idToken"].as_str().unwrap_or_default().to_string();
        let refresh_token = raw["refreshToken"].as_str().unwrap_or_default().to_string();
        let uid = raw["localId"].as_str().unwrap_or_default().to_string();
        let expires_in_secs = raw["expiresIn"]
            .as_str()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(3600);
        let display_name = raw["displayName"]
            .as_str()
            .or_else(|| raw["fullName"].as_str())
            .unwrap_or_default()
            .to_string();
        let email_verified = raw["emailVerified"].as_bool().unwrap_or(true);
        Ok(AuthTokenResponse {
            uid,
            email: raw["email"].as_str().unwrap_or_default().to_string(),
            display_name,
            id_token,
            refresh_token,
            expires_in_secs,
            email_verified,
            provider: "google.com".to_string(),
        })
    }

    pub async fn lookup_account(&self, id_token: &str) -> SyncResult<AccountLookup> {
        let url = format!(
            "{}/accounts:lookup?key={}",
            self.cfg.endpoints.identity_toolkit_base.trim_end_matches('/'),
            self.cfg.api_key
        );
        let raw = self
            .post_json(&url, &serde_json::json!({ "idToken": id_token }))
            .await?;
        let u = raw
            .pointer("/users/0")
            .ok_or_else(|| SyncError::Auth("Account lookup returned no user.".into()))?;
        Ok(AccountLookup {
            uid: u["localId"].as_str().unwrap_or_default().to_string(),
            email: u["email"].as_str().unwrap_or_default().to_string(),
            display_name: u["displayName"].as_str().unwrap_or_default().to_string(),
            email_verified: u["emailVerified"].as_bool().unwrap_or(false),
        })
    }

    pub async fn update_display_name(&self, id_token: &str, display_name: &str) -> SyncResult<()> {
        let url = format!(
            "{}/accounts:update?key={}",
            self.cfg.endpoints.identity_toolkit_base.trim_end_matches('/'),
            self.cfg.api_key
        );
        let _ = self
            .post_json(
                &url,
                &serde_json::json!({
                    "idToken": id_token,
                    "displayName": display_name.trim().chars().take(32).collect::<String>(),
                    "returnSecureToken": false
                }),
            )
            .await?;
        Ok(())
    }

    pub async fn send_password_reset(&self, email: &str) -> SyncResult<()> {
        if !self.cfg.is_configured() {
            return Err(SyncError::Unconfigured);
        }
        let url = format!(
            "{}/accounts:sendOobCode?key={}",
            self.cfg.endpoints.identity_toolkit_base.trim_end_matches('/'),
            self.cfg.api_key
        );
        let _ = self
            .post_json(
                &url,
                &serde_json::json!({
                    "requestType": "PASSWORD_RESET",
                    "email": email.trim()
                }),
            )
            .await?;
        Ok(())
    }

    pub async fn send_verification_email(&self, id_token: &str) -> SyncResult<()> {
        let url = format!(
            "{}/accounts:sendOobCode?key={}",
            self.cfg.endpoints.identity_toolkit_base.trim_end_matches('/'),
            self.cfg.api_key
        );
        let _ = self
            .post_json(
                &url,
                &serde_json::json!({
                    "requestType": "VERIFY_EMAIL",
                    "idToken": id_token
                }),
            )
            .await?;
        Ok(())
    }

    pub async fn delete_account(&self, id_token: &str) -> SyncResult<()> {
        let url = format!(
            "{}/accounts:delete?key={}",
            self.cfg.endpoints.identity_toolkit_base.trim_end_matches('/'),
            self.cfg.api_key
        );
        let _ = self
            .post_json(&url, &serde_json::json!({ "idToken": id_token }))
            .await?;
        Ok(())
    }

    pub async fn refresh_id_token(&self, refresh_token: &str) -> SyncResult<(String, String, i64)> {
        if !self.cfg.is_configured() {
            return Err(SyncError::Unconfigured);
        }
        let url = format!(
            "{}/token?key={}",
            self.cfg.endpoints.secure_token_base.trim_end_matches('/'),
            self.cfg.api_key
        );
        let form_body = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "refresh_token")
            .append_pair("refresh_token", refresh_token)
            .finish();
        let resp = self
            .http
            .post(&url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(form_body)
            .send()
            .await
            .map_err(|e| SyncError::Network(e.to_string()))?;
        let ok = resp.status().is_success();
        let raw: Value = resp
            .json()
            .await
            .unwrap_or_else(|_| serde_json::json!({}));
        if !ok {
            return Err(SyncError::Auth(Self::extract_auth_error(&raw)));
        }
        let id_token = raw["id_token"].as_str().unwrap_or_default().to_string();
        let new_refresh = raw["refresh_token"]
            .as_str()
            .unwrap_or(refresh_token)
            .to_string();
        let expires_in = raw["expires_in"]
            .as_str()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(3600);
        if id_token.is_empty() {
            return Err(SyncError::Auth("Token refresh returned empty ID token.".into()));
        }
        Ok((id_token, new_refresh, expires_in))
    }
}
