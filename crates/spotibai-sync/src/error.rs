use thiserror::Error;

pub type SyncResult<T> = Result<T, SyncError>;

#[derive(Debug, Error)]
pub enum SyncError {
    #[error("Cloud sync is not configured")]
    Unconfigured,
    #[error("Google sign-in is not configured on this build")]
    GoogleOAuthNotConfigured,
    #[error("Not signed in to a cloud account")]
    NotSignedIn,
    #[error("{0}")]
    Auth(String),
    #[error("Network error: {0}")]
    Network(String),
    #[error("Firestore error ({status}): {message}")]
    Firestore { status: u16, message: String },
    #[error("Vault error: {0}")]
    Vault(String),
    #[error("Database error: {0}")]
    Database(String),
    #[error("OAuth canceled")]
    OAuthCanceled,
    #[error("OAuth error: {0}")]
    OAuth(String),
    #[error("Serialization error: {0}")]
    Serde(String),
}

impl SyncError {
    pub fn is_offline_or_transient(&self) -> bool {
        match self {
            SyncError::Network(_) => true,
            SyncError::Firestore { status, .. } => matches!(*status, 408 | 429 | 500..=599),
            _ => false,
        }
    }
}

impl From<spotibai_db::DbError> for SyncError {
    fn from(e: spotibai_db::DbError) -> Self {
        SyncError::Database(e.to_string())
    }
}

impl From<serde_json::Error> for SyncError {
    fn from(e: serde_json::Error) -> Self {
        SyncError::Serde(e.to_string())
    }
}

pub fn map_firebase_error_code(raw: &str) -> String {
    let code = raw.split(':').next().unwrap_or(raw).trim();
    match code {
        "EMAIL_EXISTS" => "An account with this email already exists.".to_string(),
        "INVALID_EMAIL" => "Please enter a valid email address.".to_string(),
        "INVALID_LOGIN_CREDENTIALS" | "EMAIL_NOT_FOUND" | "INVALID_PASSWORD" => {
            "Incorrect email or password.".to_string()
        }
        "USER_DISABLED" => "This account has been disabled.".to_string(),
        "TOO_MANY_ATTEMPTS_TRY_LATER" => {
            "Too many attempts. Please wait a moment and try again.".to_string()
        }
        "WEAK_PASSWORD" => "Password must be at least 6 characters.".to_string(),
        "CREDENTIAL_TOO_OLD_LOGIN_AGAIN" | "TOKEN_EXPIRED" | "INVALID_REFRESH_TOKEN" => {
            "For security, please sign in again before completing this action.".to_string()
        }
        "OPERATION_NOT_ALLOWED" => {
            "This sign-in method is not enabled in Firebase Console.".to_string()
        }
        "USER_NOT_FOUND" => "No account was found for that email address.".to_string(),
        _ if raw.trim().is_empty() => "Authentication failed. Please try again.".to_string(),
        _ => raw.replace('_', " "),
    }
}
