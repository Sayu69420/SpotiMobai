use serde::{Deserialize, Serialize};

fn def_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncOptions {
    #[serde(default = "def_true")]
    pub playlists: bool,
    #[serde(default = "def_true")]
    pub favorites: bool,
    #[serde(default = "def_true")]
    pub history: bool,
    #[serde(default = "def_true")]
    pub preferences: bool,
    #[serde(default = "def_true")]
    pub session: bool,
}

impl Default for CloudSyncOptions {
    fn default() -> Self {
        Self {
            playlists: true,
            favorites: true,
            history: true,
            preferences: true,
            session: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CloudSyncState {
    Unconfigured,
    SignedOut,
    Synced,
    Syncing,
    Offline,
    Error,
}

impl Default for CloudSyncState {
    fn default() -> Self {
        Self::SignedOut
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CloudAuthLinkMode {
    LinkCurrent,
    CreateNew,
}

impl Default for CloudAuthLinkMode {
    fn default() -> Self {
        Self::LinkCurrent
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAccountStatus {
    pub configured: bool,
    pub google_oauth_configured: bool,
    pub signed_in: bool,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub uid: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub email_verified: bool,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub sync_enabled: bool,
    #[serde(default)]
    pub sync_state: CloudSyncState,
    #[serde(default)]
    pub pending_changes: u64,
    #[serde(default)]
    pub last_synced_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub sync_options: CloudSyncOptions,
    #[serde(default)]
    pub oauth_pending: bool,
}

impl Default for CloudAccountStatus {
    fn default() -> Self {
        Self {
            configured: false,
            google_oauth_configured: false,
            signed_in: false,
            profile_id: None,
            uid: None,
            email: None,
            display_name: None,
            email_verified: false,
            provider: None,
            sync_enabled: false,
            sync_state: CloudSyncState::Unconfigured,
            pending_changes: 0,
            last_synced_at: None,
            last_error: None,
            sync_options: CloudSyncOptions::default(),
            oauth_pending: false,
        }
    }
}
