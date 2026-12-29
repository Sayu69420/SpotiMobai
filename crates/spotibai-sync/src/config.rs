use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

pub const DEFAULT_FIREBASE_PROJECT_ID: &str = "spotibai-bcf3a";
pub const DEFAULT_FIREBASE_API_KEY: &str = "AIzaSyCa1wBZnYYh2HavsJgYiuPagTcvI6MS5is";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeFirebaseFile {
    api_key: Option<String>,
    project_id: Option<String>,
    google_oauth_client_id: Option<String>,
    google_oauth_client_secret: Option<String>,
}

#[derive(Debug, Clone)]
pub struct FirebaseEndpoints {
    pub identity_toolkit_base: String,
    pub secure_token_base: String,
    pub firestore_base: String,
    pub google_oauth_auth_url: String,
    pub google_oauth_token_url: String,
}

impl FirebaseEndpoints {
    pub fn production() -> Self {
        Self {
            identity_toolkit_base: "https://identitytoolkit.googleapis.com/v1".to_string(),
            secure_token_base: "https://securetoken.googleapis.com/v1".to_string(),
            firestore_base: "https://firestore.googleapis.com/v1".to_string(),
            google_oauth_auth_url: "https://accounts.google.com/o/oauth2/v2/auth".to_string(),
            google_oauth_token_url: "https://oauth2.googleapis.com/token".to_string(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct FirebaseConfig {
    pub api_key: String,
    pub project_id: String,
    pub google_oauth_client_id: Option<String>,
    pub google_oauth_client_secret: Option<String>,
    pub endpoints: FirebaseEndpoints,
}

impl FirebaseConfig {
    pub fn load(data_dir: &Path) -> Self {
        let file_cfg = fs::read_to_string(data_dir.join("firebase-config.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<RuntimeFirebaseFile>(&s).ok())
            .unwrap_or_default();

        let pick = |env_name: &str, file_val: Option<String>, compile_opt: Option<&str>, fallback: &str| -> String {
            if let Ok(v) = std::env::var(env_name) {
                let t = v.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
            if let Some(v) = file_val {
                let t = v.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
            if let Some(v) = compile_opt {
                let t = v.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
            fallback.to_string()
        };

        let pick_opt = |env_name: &str, file_val: Option<String>, compile_opt: Option<&str>| -> Option<String> {
            let s = pick(env_name, file_val, compile_opt, "");
            if s.is_empty() { None } else { Some(s) }
        };

        Self {
            api_key: pick(
                "SPOTIBAI_FIREBASE_API_KEY",
                file_cfg.api_key,
                option_env!("SPOTIBAI_FIREBASE_API_KEY"),
                DEFAULT_FIREBASE_API_KEY,
            ),
            project_id: pick(
                "SPOTIBAI_FIREBASE_PROJECT_ID",
                file_cfg.project_id,
                option_env!("SPOTIBAI_FIREBASE_PROJECT_ID"),
                DEFAULT_FIREBASE_PROJECT_ID,
            ),
            google_oauth_client_id: pick_opt(
                "SPOTIBAI_GOOGLE_OAUTH_CLIENT_ID",
                file_cfg.google_oauth_client_id,
                option_env!("SPOTIBAI_GOOGLE_OAUTH_CLIENT_ID"),
            ),
            google_oauth_client_secret: pick_opt(
                "SPOTIBAI_GOOGLE_OAUTH_CLIENT_SECRET",
                file_cfg.google_oauth_client_secret,
                option_env!("SPOTIBAI_GOOGLE_OAUTH_CLIENT_SECRET"),
            ),
            endpoints: FirebaseEndpoints::production(),
        }
    }

    pub fn is_configured(&self) -> bool {
        !self.api_key.trim().is_empty() && !self.project_id.trim().is_empty()
    }

    pub fn is_google_oauth_configured(&self) -> bool {
        self.is_configured()
            && self
                .google_oauth_client_id
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
    }
}
