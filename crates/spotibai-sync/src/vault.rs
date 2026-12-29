use serde::{Deserialize, Serialize};
use spotibai_platform_win::{delete_vault_file, read_vault_file, write_vault_file, AppPaths};
use crate::error::{SyncError, SyncResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSession {
    pub uid: String,
    pub email: String,
    #[serde(default)]
    pub display_name: String,
    pub refresh_token: String,
    pub provider: String,
    #[serde(default)]
    pub email_verified: bool,
}

#[derive(Debug, Clone)]
pub struct CachedIdToken {
    pub token: String,
    pub expires_at_ms: i64,
}

impl CachedIdToken {
    /// Refresh 5 minutes before expiry so REST calls never race an expiring JWT.
    pub fn is_valid_at(&self, now_ms: i64) -> bool {
        self.expires_at_ms - 300_000 > now_ms
    }
}

pub fn save_vault_session(paths: &AppPaths, profile_id: &str, session: &VaultSession) -> SyncResult<()> {
    let path = paths
        .auth_vault_path(profile_id)
        .ok_or_else(|| SyncError::Vault("Invalid profile ID for vault path".into()))?;
    let json = serde_json::to_vec(session)?;
    write_vault_file(&path, &json).map_err(SyncError::Vault)
}

pub fn load_vault_session(paths: &AppPaths, profile_id: &str) -> SyncResult<Option<VaultSession>> {
    let Some(path) = paths.auth_vault_path(profile_id) else {
        return Ok(None);
    };
    let Some(bytes) = read_vault_file(&path).map_err(SyncError::Vault)? else {
        return Ok(None);
    };
    let session = serde_json::from_slice::<VaultSession>(&bytes)
        .map_err(|e| SyncError::Vault(format!("Invalid vault JSON: {e}")))?;
    Ok(Some(session))
}

pub fn clear_vault_session(paths: &AppPaths, profile_id: &str) -> SyncResult<()> {
    if let Some(path) = paths.auth_vault_path(profile_id) {
        delete_vault_file(&path).map_err(SyncError::Vault)?;
    }
    Ok(())
}
