pub mod auth;
pub mod config;
pub mod error;
pub mod firestore;
pub mod firestore_value;
pub mod merge;
pub mod oauth;
pub mod sync_engine;
pub mod vault;

pub use auth::{AccountLookup, AuthTokenResponse, FirebaseAuthClient};
pub use config::{
    FirebaseConfig, FirebaseEndpoints, DEFAULT_FIREBASE_API_KEY, DEFAULT_FIREBASE_PROJECT_ID,
};
pub use error::{map_firebase_error_code, SyncError, SyncResult};
pub use firestore::{FirestoreClient, FirestoreDoc};
pub use firestore_value::{
    fs_fields_to_json_obj, fs_value_to_json, json_obj_to_fs_fields, json_to_fs_value,
};
pub use merge::{
    apply_synced_discord_prefs, apply_synced_preferences_to_profile, build_synced_preferences_doc,
    cloud_doc_to_playlist, cloud_doc_to_session, encode_avatar_thumb_base64, merge_eq_and_meta,
    merge_favorites, merge_history_month, playlist_to_cloud_shards, reassemble_playlist_shards,
    session_to_cloud_doc,
};
pub use oauth::{
    build_google_authorize_url, generate_oauth_state, generate_pkce_pair,
    parse_oauth_callback_request, run_google_pkce_flow,
};
pub use sync_engine::CloudSyncController;
pub use vault::{
    clear_vault_session, load_vault_session, save_vault_session, CachedIdToken, VaultSession,
};
