use tauri::{AppHandle, State};
use tauri_plugin_shell::ShellExt;
use spotibai_core::{CloudAccountStatus, CloudAuthLinkMode, CloudSyncOptions};
use spotibai_db::ProfileRepo;
use crate::state::AppState;

fn build_auth_response(
    app: &AppHandle,
    state: &AppState,
    active_profile_id: String,
    status: CloudAccountStatus,
) -> serde_json::Value {
    let repo = ProfileRepo::new(state.db.clone());
    let mut profiles = repo.list().unwrap_or_default();
    for p in &mut profiles {
        if let Some(ref raw) = p.avatar_path {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && !trimmed.starts_with("http") && !trimmed.starts_with("data:") {
                if let Some(dir) = state.paths.profile_dir(&p.id) {
                    if let Some(full) = spotibai_platform_win::AppPaths::ensure_safe_child(&dir, trimmed) {
                        if full.exists() {
                            p.avatar_data_url = Some(format!(
                                "http://spotibai.localhost/avatar/{}/{}",
                                p.id, trimmed
                            ));
                        }
                    }
                }
            }
        }
    }
    let prefs = state.prefs.get_merged();
    state.audio.set_autoplay(prefs.autoplay_enabled);
    let use_glass = prefs.theme.is_glass()
        && !prefs.performance_mode
        && !state.efficiency_state.read().active;
    state.apply_material_now(app, prefs.theme, use_glass);
    serde_json::json!({
        "status": status,
        "activeProfileId": active_profile_id,
        "profiles": profiles,
        "preferences": prefs,
    })
}

#[tauri::command]
pub async fn cloud_get_status(state: State<'_, AppState>) -> Result<CloudAccountStatus, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.cloud_sync.get_status())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cloud_register_email(
    app: AppHandle,
    state: State<'_, AppState>,
    email: String,
    password: String,
    display_name: String,
    link_mode: Option<CloudAuthLinkMode>,
) -> Result<serde_json::Value, String> {
    let mode = link_mode.unwrap_or(CloudAuthLinkMode::LinkCurrent);
    let (pid, status) = state
        .cloud_sync
        .register_email(&email, &password, &display_name, mode)
        .await
        .map_err(|e| e.to_string())?;
    Ok(build_auth_response(&app, &state, pid, status))
}

#[tauri::command]
pub async fn cloud_login_email(
    app: AppHandle,
    state: State<'_, AppState>,
    email: String,
    password: String,
    link_mode: Option<CloudAuthLinkMode>,
) -> Result<serde_json::Value, String> {
    let mode = link_mode.unwrap_or(CloudAuthLinkMode::LinkCurrent);
    let (pid, status) = state
        .cloud_sync
        .login_email(&email, &password, mode)
        .await
        .map_err(|e| e.to_string())?;
    Ok(build_auth_response(&app, &state, pid, status))
}

#[tauri::command]
pub async fn cloud_login_google(
    app: AppHandle,
    state: State<'_, AppState>,
    link_mode: Option<CloudAuthLinkMode>,
) -> Result<serde_json::Value, String> {
    let mode = link_mode.unwrap_or(CloudAuthLinkMode::LinkCurrent);
    let app_for_open = app.clone();
    let (pid, status) = state
        .cloud_sync
        .login_google(mode, move |url| {
            #[allow(deprecated)]
            app_for_open
                .shell()
                .open(url, None)
                .map_err(|e| format!("Failed to open browser: {e}"))
        })
        .await
        .map_err(|e| e.to_string())?;
    Ok(build_auth_response(&app, &state, pid, status))
}

#[tauri::command]
pub async fn cloud_cancel_oauth(state: State<'_, AppState>) -> Result<bool, String> {
    state.cloud_sync.cancel_oauth();
    Ok(true)
}

#[tauri::command]
pub async fn cloud_send_password_reset(
    state: State<'_, AppState>,
    email: String,
) -> Result<bool, String> {
    state
        .cloud_sync
        .send_password_reset(&email)
        .await
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn cloud_send_verification(state: State<'_, AppState>) -> Result<bool, String> {
    state
        .cloud_sync
        .send_verification_email()
        .await
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn cloud_logout(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    let status = tokio::task::spawn_blocking(move || st.cloud_sync.logout())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let pid = state.db.active_profile_id();
    Ok(build_auth_response(&app, &state, pid, status))
}

#[tauri::command]
pub async fn cloud_delete_account(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let status = state
        .cloud_sync
        .delete_account()
        .await
        .map_err(|e| e.to_string())?;
    let pid = state.db.active_profile_id();
    Ok(build_auth_response(&app, &state, pid, status))
}

#[tauri::command]
pub async fn cloud_sync_now(state: State<'_, AppState>) -> Result<CloudAccountStatus, String> {
    let _ = state
        .cloud_sync
        .sync_active_profile_once()
        .await
        .map_err(|e| e.to_string())?;
    Ok(state.cloud_sync.get_status())
}

#[tauri::command]
pub async fn cloud_set_sync_options(
    state: State<'_, AppState>,
    options: CloudSyncOptions,
) -> Result<CloudAccountStatus, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.cloud_sync.set_sync_options(options))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cloud_link_current_profile(
    state: State<'_, AppState>,
) -> Result<CloudAccountStatus, String> {
    state
        .cloud_sync
        .link_current_profile()
        .await
        .map_err(|e| e.to_string())
}
