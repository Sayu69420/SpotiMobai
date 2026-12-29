use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use chrono::Utc;
use parking_lot::{Mutex, RwLock};
use reqwest::Client;
use serde_json::{Map, Value};
use tokio::runtime::Handle;
use tokio::sync::Notify;
use tracing::{info, warn};
use spotibai_core::{
    CloudAccountStatus, CloudAuthLinkMode, CloudSyncOptions, CloudSyncState, DesktopPreferences,
    ProfilePreferences,
};
use spotibai_db::{Database, ProfileRepo, SyncRepo};
use spotibai_platform_win::AppPaths;
use crate::auth::{AuthTokenResponse, FirebaseAuthClient};
use crate::config::FirebaseConfig;
use crate::error::{SyncError, SyncResult};
use crate::firestore::FirestoreClient;
use crate::merge::{
    apply_synced_preferences_to_profile, build_synced_preferences_doc, cloud_doc_to_session,
    encode_avatar_thumb_base64, iso_to_epoch_ms, merge_eq_and_meta, merge_favorites,
    merge_history_month, playlist_to_cloud_shards, reassemble_playlist_shards,
    session_to_cloud_doc,
};
use crate::oauth::run_google_pkce_flow;
use crate::vault::{
    clear_vault_session, load_vault_session, save_vault_session, CachedIdToken, VaultSession,
};

pub type CloudStatusCallback = Arc<dyn Fn(CloudAccountStatus) + Send + Sync>;
pub type CloudPulledCallback = Arc<dyn Fn(Vec<String>) + Send + Sync>;
pub type PreferencesApplyCallback =
    Arc<dyn Fn(&str, &ProfilePreferences, &Map<String, Value>) + Send + Sync>;
pub type PreferencesReadCallback = Arc<dyn Fn(&str) -> DesktopPreferences + Send + Sync>;

struct InnerState {
    config: FirebaseConfig,
    auth: FirebaseAuthClient,
    firestore: FirestoreClient,
    http: Client,
    db: Database,
    paths: AppPaths,
    rt: Handle,
    sync_notify: Arc<Notify>,
    oauth_cancel: Arc<Mutex<Option<Arc<Notify>>>>,
    token_cache: Mutex<HashMap<String, CachedIdToken>>,
    status: RwLock<CloudAccountStatus>,
    dirty_wakeup: AtomicBool,
    is_quitting: AtomicBool,
    status_cb: RwLock<Option<CloudStatusCallback>>,
    pulled_cb: RwLock<Option<CloudPulledCallback>>,
    prefs_read_cb: RwLock<Option<PreferencesReadCallback>>,
    prefs_apply_cb: RwLock<Option<PreferencesApplyCallback>>,
    last_edit_dirty_at_ms: Mutex<Option<i64>>,
    last_history_dirty_at_ms: Mutex<Option<i64>>,
}

#[derive(Clone)]
pub struct CloudSyncController {
    inner: Arc<InnerState>,
}

impl CloudSyncController {
    pub fn new(
        rt: Handle,
        http: Client,
        db: Database,
        paths: AppPaths,
        config: FirebaseConfig,
    ) -> Self {
        let auth = FirebaseAuthClient::new(http.clone(), config.clone());
        let firestore = FirestoreClient::new(
            http.clone(),
            &config.endpoints.firestore_base,
            &config.project_id,
        );
        let configured = config.is_configured();
        let google_ok = config.is_google_oauth_configured();
        let initial_state = if configured {
            CloudSyncState::SignedOut
        } else {
            CloudSyncState::Unconfigured
        };
        let inner = Arc::new(InnerState {
            config,
            auth,
            firestore,
            http,
            db,
            paths,
            rt: rt.clone(),
            sync_notify: Arc::new(Notify::new()),
            oauth_cancel: Arc::new(Mutex::new(None)),
            token_cache: Mutex::new(HashMap::new()),
            status: RwLock::new(CloudAccountStatus {
                configured,
                google_oauth_configured: google_ok,
                sync_state: initial_state,
                ..CloudAccountStatus::default()
            }),
            dirty_wakeup: AtomicBool::new(false),
            is_quitting: AtomicBool::new(false),
            status_cb: RwLock::new(None),
            pulled_cb: RwLock::new(None),
            prefs_read_cb: RwLock::new(None),
            prefs_apply_cb: RwLock::new(None),
            last_edit_dirty_at_ms: Mutex::new(None),
            last_history_dirty_at_ms: Mutex::new(None),
        });

        let controller = Self { inner };
        controller.refresh_local_status();
        controller.spawn_worker();
        controller
    }

    pub fn set_status_callback(&self, cb: CloudStatusCallback) {
        *self.inner.status_cb.write() = Some(cb);
    }

    pub fn set_pulled_callback(&self, cb: CloudPulledCallback) {
        *self.inner.pulled_cb.write() = Some(cb);
    }

    pub fn set_preferences_hooks(
        &self,
        read_cb: PreferencesReadCallback,
        apply_cb: PreferencesApplyCallback,
    ) {
        *self.inner.prefs_read_cb.write() = Some(read_cb);
        *self.inner.prefs_apply_cb.write() = Some(apply_cb);
    }

    pub fn get_status(&self) -> CloudAccountStatus {
        self.refresh_local_status();
        self.inner.status.read().clone()
    }

    pub fn refresh_local_status(&self) {
        let configured = self.inner.config.is_configured();
        let google_ok = self.inner.config.is_google_oauth_configured();
        let pid = self.inner.db.active_profile_id();
        let profile = ProfileRepo::new(self.inner.db.clone()).get_by_id(&pid).ok().flatten();
        let sync_repo = SyncRepo::new(self.inner.db.clone());
        let vault = load_vault_session(&self.inner.paths, &pid).ok().flatten();
        let pending = sync_repo.count_dirty(&pid).unwrap_or(0);
        let opts = sync_repo.get_sync_options(&pid).unwrap_or_default();
        let oauth_pending = self.inner.oauth_cancel.lock().is_some();

        let mut st = self.inner.status.write();
        st.configured = configured;
        st.google_oauth_configured = google_ok;
        st.profile_id = Some(pid.clone());
        st.pending_changes = pending;
        st.sync_options = opts;
        st.oauth_pending = oauth_pending;

        if !configured {
            st.signed_in = false;
            st.sync_enabled = false;
            st.sync_state = CloudSyncState::Unconfigured;
            return;
        }

        match (profile, vault) {
            (Some(p), Some(v)) if p.firebase_uid.as_deref() == Some(v.uid.as_str()) => {
                st.signed_in = true;
                st.uid = Some(v.uid);
                st.email = Some(v.email);
                st.display_name = Some(if !v.display_name.is_empty() { v.display_name } else { p.name });
                st.email_verified = p.email_verified || v.email_verified;
                st.provider = Some(v.provider);
                st.sync_enabled = p.sync_enabled;
                st.last_synced_at = p.last_synced_at;
                if matches!(st.sync_state, CloudSyncState::Unconfigured | CloudSyncState::SignedOut) {
                    st.sync_state = if pending > 0 { CloudSyncState::Offline } else { CloudSyncState::Synced };
                }
            }
            _ => {
                st.signed_in = false;
                st.uid = None;
                st.email = None;
                st.display_name = None;
                st.email_verified = false;
                st.provider = None;
                st.sync_enabled = false;
                st.last_synced_at = None;
                st.sync_state = CloudSyncState::SignedOut;
            }
        }
    }

    fn emit_status(&self) {
        let snap = self.inner.status.read().clone();
        if let Some(cb) = self.inner.status_cb.read().as_ref() {
            cb(snap);
        }
    }

    fn set_state(&self, state: CloudSyncState, err: Option<String>) {
        {
            let mut st = self.inner.status.write();
            st.sync_state = state;
            st.last_error = err;
        }
        self.emit_status();
    }

    pub fn notify_local_change(&self, namespace: &str) {
        let pid = self.inner.db.active_profile_id();
        if !SyncRepo::new(self.inner.db.clone()).is_sync_enabled(&pid) {
            return;
        }
        let now_ms = Utc::now().timestamp_millis();
        if namespace.starts_with("history") {
            *self.inner.last_history_dirty_at_ms.lock() = Some(now_ms);
        } else {
            *self.inner.last_edit_dirty_at_ms.lock() = Some(now_ms);
        }
        self.inner.dirty_wakeup.store(true, Ordering::Release);
        self.inner.sync_notify.notify_one();
    }

    pub fn on_profile_switched(&self) {
        self.refresh_local_status();
        self.emit_status();
        if self.inner.status.read().signed_in {
            self.inner.sync_notify.notify_one();
        }
    }

    pub fn trigger_sync_now(&self) {
        self.inner.sync_notify.notify_one();
    }

    pub fn cancel_oauth(&self) {
        if let Some(notify) = self.inner.oauth_cancel.lock().take() {
            notify.notify_waiters();
        }
        self.refresh_local_status();
        self.emit_status();
    }

    fn spawn_worker(&self) {
        let this = self.clone();
        self.inner.rt.spawn(async move {
            // Boot delay keeps cold startup < 400 ms (zero Firebase network calls during launch)
            tokio::time::sleep(Duration::from_millis(2500)).await;
            let mut backoff_idx = 0usize;
            const BACKOFF_SECS: &[u64] = &[15, 60, 300];

            // Gentle initial pull on boot if already signed in
            if this.get_status().signed_in && !this.inner.is_quitting.load(Ordering::Relaxed) {
                match this.sync_active_profile_once().await {
                    Ok(_) => backoff_idx = 0,
                    Err(e) if e.is_offline_or_transient() => {
                        this.set_state(CloudSyncState::Offline, Some(e.to_string()));
                    }
                    Err(e) => {
                        warn!("Initial cloud sync error: {e}");
                        this.set_state(CloudSyncState::Error, Some(e.to_string()));
                    }
                }
            }

            loop {
                if this.inner.is_quitting.load(Ordering::Relaxed) {
                    return;
                }
                let signed_in = this.get_status().signed_in;
                if !signed_in {
                    // Completely parked with zero timers when signed out!
                    this.inner.sync_notify.notified().await;
                    continue;
                }

                // Wait for either local change debounce wakeup or 15 min gentle pull interval
                tokio::select! {
                    _ = this.inner.sync_notify.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(900)) => {}
                }
                if this.inner.is_quitting.load(Ordering::Relaxed) {
                    return;
                }

                if this.inner.dirty_wakeup.swap(false, Ordering::AcqRel) {
                    // Debounce edits 15s / history 30s
                    let wait_secs = {
                        let has_edit = this.inner.last_edit_dirty_at_ms.lock().is_some();
                        let has_hist = this.inner.last_history_dirty_at_ms.lock().is_some();
                        if has_edit { 15 } else if has_hist { 30 } else { 0 }
                    };
                    if wait_secs > 0 {
                        tokio::time::sleep(Duration::from_secs(wait_secs)).await;
                    }
                    *this.inner.last_edit_dirty_at_ms.lock() = None;
                    *this.inner.last_history_dirty_at_ms.lock() = None;
                }

                if !this.get_status().signed_in {
                    continue;
                }

                match this.sync_active_profile_once().await {
                    Ok(_) => {
                        backoff_idx = 0;
                    }
                    Err(e) if e.is_offline_or_transient() => {
                        this.set_state(CloudSyncState::Offline, Some(e.to_string()));
                        let wait = BACKOFF_SECS[backoff_idx.min(BACKOFF_SECS.len() - 1)];
                        backoff_idx = (backoff_idx + 1).min(BACKOFF_SECS.len() - 1);
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_secs(wait)) => {}
                            _ = this.inner.sync_notify.notified() => {}
                        }
                    }
                    Err(e) => {
                        warn!("Cloud sync error: {e}");
                        this.set_state(CloudSyncState::Error, Some(e.to_string()));
                    }
                }
            }
        });
    }

    pub fn flush_on_quit_sync(&self, timeout: Duration) {
        self.inner.is_quitting.store(true, Ordering::SeqCst);
        self.inner.sync_notify.notify_waiters();
        let st = self.get_status();
        if !st.signed_in || !st.sync_enabled || st.pending_changes == 0 {
            return;
        }
        let this = self.clone();
        let _ = std::thread::scope(|_| {
            let (tx, rx) = std::sync::mpsc::channel();
            self.inner.rt.spawn(async move {
                let _ = this.sync_active_profile_once().await;
                let _ = tx.send(());
            });
            let _ = rx.recv_timeout(timeout);
        });
    }

    // ---------- Auth & Profile Linking ----------

    async fn finalize_auth(
        &self,
        tok: AuthTokenResponse,
        link_mode: CloudAuthLinkMode,
    ) -> SyncResult<(String, CloudAccountStatus)> {
        let sync_repo = SyncRepo::new(self.inner.db.clone());
        let profile_repo = ProfileRepo::new(self.inner.db.clone());

        let target_pid = if let Some(existing_pid) = sync_repo.find_profile_by_firebase_uid(&tok.uid)? {
            profile_repo.set_active_profile_id(&existing_pid)?;
            existing_pid
        } else {
            match link_mode {
                CloudAuthLinkMode::CreateNew => {
                    let display = if !tok.display_name.trim().is_empty() {
                        tok.display_name.trim().chars().take(32).collect::<String>()
                    } else {
                        tok.email.split('@').next().unwrap_or("Listener").chars().take(32).collect()
                    };
                    let created = profile_repo.create(&display, None, None, None)?;
                    profile_repo.set_active_profile_id(&created.id)?;
                    created.id
                }
                CloudAuthLinkMode::LinkCurrent => profile_repo.get_active_profile_id(),
            }
        };

        let vault = VaultSession {
            uid: tok.uid.clone(),
            email: tok.email.clone(),
            display_name: tok.display_name.clone(),
            refresh_token: tok.refresh_token.clone(),
            provider: tok.provider.clone(),
            email_verified: tok.email_verified,
        };
        save_vault_session(&self.inner.paths, &target_pid, &vault)?;
        let now_ms = Utc::now().timestamp_millis();
        self.inner.token_cache.lock().insert(
            target_pid.clone(),
            CachedIdToken {
                token: tok.id_token,
                expires_at_ms: now_ms + tok.expires_in_secs * 1000,
            },
        );
        sync_repo.link_profile_cloud(&target_pid, &tok.uid, &tok.email, tok.email_verified, true)?;
        sync_repo.mark_all_namespaces_dirty(&target_pid)?;

        self.refresh_local_status();
        self.emit_status();
        self.inner.sync_notify.notify_one();
        Ok((target_pid, self.get_status()))
    }

    pub async fn register_email(
        &self,
        email: &str,
        password: &str,
        display_name: &str,
        link_mode: CloudAuthLinkMode,
    ) -> SyncResult<(String, CloudAccountStatus)> {
        let tok = self
            .inner
            .auth
            .register_email(email, password, display_name)
            .await?;
        self.finalize_auth(tok, link_mode).await
    }

    pub async fn login_email(
        &self,
        email: &str,
        password: &str,
        link_mode: CloudAuthLinkMode,
    ) -> SyncResult<(String, CloudAccountStatus)> {
        let tok = self.inner.auth.login_email(email, password).await?;
        self.finalize_auth(tok, link_mode).await
    }

    pub async fn login_google<F>(
        &self,
        link_mode: CloudAuthLinkMode,
        open_browser: F,
    ) -> SyncResult<(String, CloudAccountStatus)>
    where
        F: FnOnce(&str) -> Result<(), String>,
    {
        if !self.inner.config.is_configured() {
            return Err(SyncError::Unconfigured);
        }
        if !self.inner.config.is_google_oauth_configured() {
            return Err(SyncError::GoogleOAuthNotConfigured);
        }
        let cancel = Arc::new(Notify::new());
        *self.inner.oauth_cancel.lock() = Some(cancel.clone());
        self.refresh_local_status();
        self.emit_status();

        let flow_res = run_google_pkce_flow(&self.inner.http, &self.inner.config, cancel, open_browser).await;
        *self.inner.oauth_cancel.lock() = None;
        self.refresh_local_status();
        self.emit_status();

        let google_id_token = flow_res?;
        let tok = self
            .inner
            .auth
            .sign_in_with_google_id_token(&google_id_token)
            .await?;
        self.finalize_auth(tok, link_mode).await
    }

    pub async fn send_password_reset(&self, email: &str) -> SyncResult<()> {
        self.inner.auth.send_password_reset(email).await
    }

    pub async fn send_verification_email(&self) -> SyncResult<()> {
        let pid = self.inner.db.active_profile_id();
        let (id_token, _) = self.get_valid_id_token(&pid).await?;
        self.inner.auth.send_verification_email(&id_token).await
    }

    pub async fn link_current_profile(&self) -> SyncResult<CloudAccountStatus> {
        let pid = self.inner.db.active_profile_id();
        let sync_repo = SyncRepo::new(self.inner.db.clone());
        if load_vault_session(&self.inner.paths, &pid)?.is_none() {
            return Err(SyncError::NotSignedIn);
        }
        sync_repo.mark_all_namespaces_dirty(&pid)?;
        self.refresh_local_status();
        self.emit_status();
        let _ = self.sync_active_profile_once().await;
        Ok(self.get_status())
    }

    pub fn set_sync_options(&self, opts: CloudSyncOptions) -> SyncResult<CloudAccountStatus> {
        let pid = self.inner.db.active_profile_id();
        SyncRepo::new(self.inner.db.clone()).set_sync_options(&pid, &opts)?;
        self.refresh_local_status();
        self.emit_status();
        self.inner.sync_notify.notify_one();
        Ok(self.get_status())
    }

    pub fn logout(&self) -> SyncResult<CloudAccountStatus> {
        let pid = self.inner.db.active_profile_id();
        let _ = clear_vault_session(&self.inner.paths, &pid);
        self.inner.token_cache.lock().remove(&pid);
        SyncRepo::new(self.inner.db.clone()).unlink_profile_cloud(&pid)?;
        self.refresh_local_status();
        self.emit_status();
        Ok(self.get_status())
    }

    pub async fn delete_account(&self) -> SyncResult<CloudAccountStatus> {
        let pid = self.inner.db.active_profile_id();
        let (id_token, uid) = self.get_valid_id_token(&pid).await?;
        // Best-effort cleanup of cloud user docs before deleting Firebase Auth user
        let fs = &self.inner.firestore;
        for doc in ["sync/preferences", "sync/favorites", "sync/eq_and_meta", "sync/session"] {
            let _ = fs.delete_document(&id_token, &format!("users/{uid}/{doc}")).await;
        }
        if let Ok(pls) = fs.list_documents(&id_token, &format!("users/{uid}/playlists")).await {
            for p in pls {
                let _ = fs.delete_document(&id_token, &format!("users/{uid}/playlists/{}", p.id)).await;
            }
        }
        if let Ok(ms) = fs.list_documents(&id_token, &format!("users/{uid}/history_months")).await {
            for m in ms {
                let _ = fs.delete_document(&id_token, &format!("users/{uid}/history_months/{}", m.id)).await;
            }
        }
        let _ = fs.delete_document(&id_token, &format!("users/{uid}")).await;
        self.inner.auth.delete_account(&id_token).await?;
        self.logout()
    }

    async fn get_valid_id_token(&self, profile_id: &str) -> SyncResult<(String, String)> {
        let mut vault = load_vault_session(&self.inner.paths, profile_id)?
            .ok_or(SyncError::NotSignedIn)?;
        let now_ms = Utc::now().timestamp_millis();
        if let Some(cached) = self.inner.token_cache.lock().get(profile_id) {
            if cached.is_valid_at(now_ms) {
                return Ok((cached.token.clone(), vault.uid));
            }
        }
        let (new_id, new_refresh, expires_in) =
            self.inner.auth.refresh_id_token(&vault.refresh_token).await?;
        if new_refresh != vault.refresh_token {
            vault.refresh_token = new_refresh;
            let _ = save_vault_session(&self.inner.paths, profile_id, &vault);
        }
        self.inner.token_cache.lock().insert(
            profile_id.to_string(),
            CachedIdToken {
                token: new_id.clone(),
                expires_at_ms: now_ms + expires_in * 1000,
            },
        );
        Ok((new_id, vault.uid))
    }

    // ---------- Delta Sync Engine ----------

    pub async fn sync_active_profile_once(&self) -> SyncResult<Vec<String>> {
        if !self.inner.config.is_configured() {
            return Ok(Vec::new());
        }
        let pid = self.inner.db.active_profile_id();
        let sync_repo = SyncRepo::new(self.inner.db.clone());
        if !sync_repo.is_sync_enabled(&pid) {
            return Ok(Vec::new());
        }
        let (id_token, uid) = self.get_valid_id_token(&pid).await?;
        let opts = sync_repo.get_sync_options(&pid).unwrap_or_default();
        self.set_state(CloudSyncState::Syncing, None);

        // Refresh email verification status gently
        if let Ok(info) = self.inner.auth.lookup_account(&id_token).await {
            let _ = sync_repo.update_profile_email_verified(&pid, info.email_verified);
        }

        let now = Utc::now();
        let now_ms = now.timestamp_millis();
        let now_iso = now.to_rfc3339();
        let mut pulled_kinds: Vec<String> = Vec::new();
        let fs = &self.inner.firestore;

        // 1. Account root profile doc (preserve immutable `createdAt`)
        if let Ok(Some(profile)) = ProfileRepo::new(self.inner.db.clone()).get_by_id(&pid) {
            let remote_root = fs.get_document(&id_token, &format!("users/{uid}")).await?;
            let created_ms = remote_root
                .as_ref()
                .and_then(|d| d.data.get("createdAt"))
                .and_then(Value::as_i64)
                .unwrap_or_else(|| iso_to_epoch_ms(&profile.created_at).max(0));
            let thumb = profile
                .avatar_path
                .as_deref()
                .and_then(|name| self.inner.paths.profile_dir(&pid).map(|d| d.join(name)))
                .and_then(|path| std::fs::read(path).ok())
                .and_then(|bytes| encode_avatar_thumb_base64(&bytes));
            let device_name = std::env::var("COMPUTERNAME")
                .unwrap_or_else(|_| "Spotibai Desktop".to_string())
                .chars()
                .take(64)
                .collect::<String>();
            let mut root_map = Map::new();
            root_map.insert("uid".into(), Value::String(uid.clone()));
            root_map.insert(
                "email".into(),
                Value::String(profile.account_email.clone().unwrap_or_default()),
            );
            root_map.insert(
                "displayName".into(),
                Value::String(profile.name.chars().take(32).collect()),
            );
            root_map.insert("avatarColor".into(), Value::String(profile.avatar_color));
            root_map.insert(
                "avatarThumbBase64".into(),
                thumb.map(Value::String).unwrap_or(Value::Null),
            );
            root_map.insert("schemaVersion".into(), Value::from(1i64));
            root_map.insert("createdAt".into(), Value::from(created_ms));
            root_map.insert("updatedAt".into(), Value::from(now_ms));
            root_map.insert("lastDeviceName".into(), Value::String(device_name));
            let _ = fs.patch_document(&id_token, &format!("users/{uid}"), &root_map).await?;
            let _ = sync_repo.clear_dirty(&pid, "profile", &now_iso, None);
        }

        // 2. Preferences (strict non-machine-local allowlist)
        if opts.preferences {
            let dirty_prefs = sync_repo
                .list_dirty_namespaces(&pid)?
                .iter()
                .any(|d| d.namespace == "preferences");
            let remote_prefs = fs
                .get_document(&id_token, &format!("users/{uid}/sync/preferences"))
                .await?;
            let local_prefs = self
                .inner
                .prefs_read_cb
                .read()
                .as_ref()
                .map(|cb| cb(&pid))
                .unwrap_or_default();

            let local_pp = ProfileRepo::new(self.inner.db.clone())
                .get_preferences(&pid)
                .unwrap_or_default();

            if dirty_prefs || remote_prefs.is_none() {
                let doc = build_synced_preferences_doc(&local_prefs, &local_pp, now_ms);
                let _ = fs
                    .patch_document(&id_token, &format!("users/{uid}/sync/preferences"), &doc)
                    .await?;
                let _ = sync_repo.clear_dirty(&pid, "preferences", &now_iso, None);
            } else if let Some(ref rd) = remote_prefs {
                let mut pp = local_pp;
                apply_synced_preferences_to_profile(&mut pp, &rd.data);
                if let Some(apply) = self.inner.prefs_apply_cb.read().as_ref() {
                    apply(&pid, &pp, &rd.data);
                }
                pulled_kinds.push("preferences".into());
            }
        }

        // 3. Favorites (union + tombstones)
        if opts.favorites {
            let local_favs = sync_repo.export_favorites(&pid)?;
            let local_tombs = sync_repo.list_tombstones(&pid, "favorite")?;
            let remote_favs = fs
                .get_document(&id_token, &format!("users/{uid}/sync/favorites"))
                .await?;
            let merged = merge_favorites(
                &local_favs,
                &local_tombs,
                remote_favs.as_ref().map(|d| &d.data),
            );
            let mut fav_doc = Map::new();
            fav_doc.insert("items".into(), Value::Object(merged.cloud_items));
            fav_doc.insert("tombstones".into(), Value::Object(merged.cloud_tombstones));
            fav_doc.insert("updatedAt".into(), Value::from(now_ms));
            let _ = fs
                .patch_document(&id_token, &format!("users/{uid}/sync/favorites"), &fav_doc)
                .await?;
            sync_repo.apply_remote_favorites(&pid, &merged.local_upserts, &merged.local_deletes)?;
            sync_repo.mark_tombstones_synced(&pid, "favorite")?;
            let _ = sync_repo.clear_dirty(&pid, "favorites", &now_iso, None);
            pulled_kinds.push("favorites".into());
        }

        // 4. Playlists (1 doc per playlist, sharded if > 1500 tracks)
        if opts.playlists {
            let local_pls = sync_repo.export_playlists(&pid)?;
            let pl_tombs = sync_repo.list_tombstones(&pid, "playlist")?;
            let remote_docs = fs
                .list_documents(&id_token, &format!("users/{uid}/playlists"))
                .await?;
            let remote_map: HashMap<String, Map<String, Value>> = remote_docs
                .into_iter()
                .map(|d| (d.id, d.data))
                .collect();
            let mut reassembled = reassemble_playlist_shards(&remote_map);
            let tomb_map: HashMap<String, i64> = pl_tombs
                .iter()
                .map(|t| (t.entity_id.clone(), iso_to_epoch_ms(&t.deleted_at)))
                .collect();

            let mut seen_ids = HashSet::new();
            for lp in &local_pls {
                seen_ids.insert(lp.id.clone());
                let local_upd = iso_to_epoch_ms(&lp.updated_at);
                if let Some((rp, remote_del)) = reassembled.get(&lp.id) {
                    let remote_upd = iso_to_epoch_ms(&rp.updated_at);
                    if remote_del.is_some_and(|d| d >= local_upd) {
                        sync_repo.delete_remote_playlist(&pid, &lp.id)?;
                        continue;
                    }
                    if remote_upd > local_upd && remote_del.is_none() {
                        sync_repo.apply_remote_playlist(&pid, rp)?;
                        continue;
                    }
                }
                for (shard_id, mut shard_doc) in playlist_to_cloud_shards(lp, None) {
                    if let Some(existing_created) = remote_map
                        .get(&shard_id)
                        .and_then(|d| d.get("createdAt"))
                        .and_then(Value::as_i64)
                    {
                        shard_doc.insert("createdAt".into(), Value::from(existing_created));
                    }
                    let _ = fs
                        .patch_document(
                            &id_token,
                            &format!("users/{uid}/playlists/{shard_id}"),
                            &shard_doc,
                        )
                        .await?;
                }
            }
            for (rid, (rp, remote_del)) in reassembled.drain() {
                if seen_ids.contains(&rid) || remote_del.is_some() {
                    continue;
                }
                let remote_upd = iso_to_epoch_ms(&rp.updated_at);
                if tomb_map.get(&rid).is_some_and(|&d| d >= remote_upd) {
                    if let Some(rd) = remote_map.get(&rid) {
                        let mut tomb_doc = rd.clone();
                        tomb_doc.insert("deletedAt".into(), Value::from(tomb_map[&rid]));
                        tomb_doc.insert("updatedAt".into(), Value::from(now_ms));
                        tomb_doc.insert("tracks".into(), Value::Array(vec![]));
                        let _ = fs
                            .patch_document(&id_token, &format!("users/{uid}/playlists/{rid}"), &tomb_doc)
                            .await?;
                    }
                    continue;
                }
                sync_repo.apply_remote_playlist(&pid, &rp)?;
            }
            sync_repo.mark_tombstones_synced(&pid, "playlist")?;
            let _ = sync_repo.clear_dirty(&pid, "playlists", &now_iso, None);
            pulled_kinds.push("playlists".into());
        }

        // 5. EQ presets, track volumes, search history, dismissed tracks
        if opts.preferences {
            let local_meta = sync_repo.export_eq_and_meta(&pid)?;
            let eq_tombs = sync_repo.list_tombstones(&pid, "eq_preset")?;
            let vol_tombs = sync_repo.list_tombstones(&pid, "track_volume")?;
            let remote_meta = fs
                .get_document(&id_token, &format!("users/{uid}/sync/eq_and_meta"))
                .await?;
            let (doc, merged, del_eq, del_vol) = merge_eq_and_meta(
                &local_meta,
                &eq_tombs,
                &vol_tombs,
                remote_meta.as_ref().map(|d| &d.data),
                now_ms,
            );
            let _ = fs
                .patch_document(&id_token, &format!("users/{uid}/sync/eq_and_meta"), &doc)
                .await?;
            sync_repo.apply_remote_eq_and_meta(&pid, &merged, &del_eq, &del_vol)?;
            sync_repo.mark_tombstones_synced(&pid, "eq_preset")?;
            sync_repo.mark_tombstones_synced(&pid, "track_volume")?;
            let _ = sync_repo.clear_dirty(&pid, "eq_and_meta", &now_iso, None);
        }

        // 6. Monthly listening history buckets (YYYY-MM)
        if opts.history {
            let dirty_months: Vec<String> = sync_repo
                .list_dirty_namespaces(&pid)?
                .into_iter()
                .filter_map(|d| d.namespace.strip_prefix("history:").map(str::to_string))
                .filter(|m| m.len() == 7)
                .collect();
            let mut target_months: HashSet<String> = dirty_months.into_iter().collect();
            for m in sync_repo.list_history_months(&pid)? {
                target_months.insert(m);
            }
            let remote_months = fs
                .list_documents(&id_token, &format!("users/{uid}/history_months"))
                .await?;
            let mut remote_month_map: HashMap<String, Map<String, Value>> = remote_months
                .into_iter()
                .map(|d| {
                    target_months.insert(d.id[..7.min(d.id.len())].to_string());
                    (d.id, d.data)
                })
                .collect();

            for month in target_months {
                if month.len() != 7 {
                    continue;
                }
                let local_sessions = sync_repo.export_history_month(&pid, &month)?;
                let remote_doc = remote_month_map.remove(&month);
                if local_sessions.is_empty() && remote_doc.is_none() {
                    continue;
                }
                let (doc, merged_sessions) =
                    merge_history_month(&month, &local_sessions, remote_doc.as_ref(), now_ms);
                let _ = fs
                    .patch_document(
                        &id_token,
                        &format!("users/{uid}/history_months/{month}"),
                        &doc,
                    )
                    .await?;
                sync_repo.apply_remote_history_sessions(&pid, &merged_sessions)?;
                let _ = sync_repo.clear_dirty(&pid, &format!("history:{month}"), &now_iso, None);
            }
            let _ = sync_repo.clear_dirty(&pid, "history:clear", &now_iso, None);
            pulled_kinds.push("history".into());
        }

        // 7. Optional cross-device session resume
        if opts.session {
            let local_sess = sync_repo.export_session(&pid)?;
            let remote_sess = fs
                .get_document(&id_token, &format!("users/{uid}/sync/session"))
                .await?;
            let local_upd = local_sess
                .as_ref()
                .map(|s| iso_to_epoch_ms(&s.updated_at))
                .unwrap_or(0);
            let remote_upd = remote_sess
                .as_ref()
                .and_then(|d| d.data.get("updatedAt"))
                .and_then(Value::as_i64)
                .unwrap_or(0);

            if remote_upd > local_upd {
                if let Some(ref rd) = remote_sess {
                    if let Some(sess) = cloud_doc_to_session(&rd.data) {
                        sync_repo.apply_remote_session(&pid, &sess)?;
                        pulled_kinds.push("session".into());
                    }
                }
            } else if let Some(ref ls) = local_sess {
                let doc = session_to_cloud_doc(ls, now_ms);
                let _ = fs
                    .patch_document(&id_token, &format!("users/{uid}/sync/session"), &doc)
                    .await?;
            }
            let _ = sync_repo.clear_dirty(&pid, "session", &now_iso, None);
        }

        let _ = sync_repo.prune_synced_tombstones(90);
        let _ = sync_repo.update_profile_last_synced(&pid, &now_iso);
        self.refresh_local_status();
        self.set_state(CloudSyncState::Synced, None);
        info!("Cloud sync completed for profile {pid} (pulled: {:?})", pulled_kinds);

        if !pulled_kinds.is_empty() {
            if let Some(cb) = self.inner.pulled_cb.read().as_ref() {
                cb(pulled_kinds.clone());
            }
        }
        Ok(pulled_kinds)
    }
}
