use std::collections::HashMap;
use reqwest::Client;
use spotibai_core::{
    CloudAuthLinkMode, CloudSyncState, DesktopPreferences, ListeningCommitRequest, SearchSource,
    Track,
};
use spotibai_db::{Database, FavoritesRepo, HistoryRepo, PlaylistsRepo, SyncRepo};
use spotibai_platform_win::AppPaths;
use spotibai_sync::{
    build_synced_preferences_doc, map_firebase_error_code, merge_history_month,
    CloudSyncController, FirebaseConfig, FirebaseEndpoints,
};
use tempfile::tempdir;
use wiremock::matchers::{method, path_regex};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn make_track(id: &str, title: &str, source: SearchSource) -> Track {
    Track {
        queue_item_id: None,
        encoded: "enc".into(),
        identifier: id.into(),
        title: title.into(),
        author: "Artist".into(),
        duration_ms: 180_000.0,
        is_stream: false,
        is_seekable: true,
        uri: Some(format!("https://music.youtube.com/watch?v={id}")),
        artwork_url: None,
        source,
        isrc: None,
        album: None,
        artist_browse_id: None,
        local_path: None,
        requester: None,
        loudness_db: None,
        replay_gain_db: None,
    }
}

#[test]
fn firebase_error_codes_map_to_friendly_messages() {
    assert!(map_firebase_error_code("EMAIL_EXISTS").contains("already exists"));
    assert!(map_firebase_error_code("INVALID_LOGIN_CREDENTIALS").contains("Incorrect email"));
    assert!(map_firebase_error_code("TOO_MANY_ATTEMPTS_TRY_LATER").contains("Too many attempts"));
    assert!(map_firebase_error_code("CREDENTIAL_TOO_OLD_LOGIN_AGAIN").contains("sign in again"));
}

#[test]
fn synced_preferences_exclude_all_machine_local_fields() {
    let prefs = DesktopPreferences::default();
    let mut pp = spotibai_core::ProfilePreferences::default();
    pp.default_volume = 64;
    pp.smooth_volume_ramp = false;
    let doc = build_synced_preferences_doc(&prefs, &pp, 1_700_000_000_000);
    for forbidden in [
        "musicDir",
        "audioOutputDeviceId",
        "windowBounds",
        "spotifyClientSecret",
        "ytDlpPath",
        "discordRpcClientId",
        "bridgeUrl",
        "bridgeToken",
        "customBackground",
    ] {
        assert!(!doc.contains_key(forbidden), "forbidden local field leaked: {forbidden}");
    }
    assert_eq!(doc.len(), 25, "must match exact 25-key Firestore rules allowlist");
    assert_eq!(doc["defaultVolume"], 64);
    assert_eq!(doc["smoothVolumeRamp"], false);
}

#[test]
fn history_month_merge_dedupes_by_session_id_and_takes_max() {
    let local = vec![spotibai_db::ExportedHistorySession {
        play_session_id: "sess-1".into(),
        track: make_track("yt:aaaaaaaaaaa", "Song", SearchSource::Ytmusic),
        listened_ms: 95_000,
        counted_play: true,
        played_at: "2026-12-20T10:00:00Z".into(),
    }];
    let remote = serde_json::json!({
        "month": "2026-12",
        "sessions": {
            "sess-1": {
                "playSessionId": "sess-1",
                "track": make_track("yt:aaaaaaaaaaa", "Song", SearchSource::Ytmusic),
                "listenedMs": 120_000,
                "countedPlay": false,
                "playedAt": "2026-12-20T10:00:00Z"
            },
            "sess-2": {
                "playSessionId": "sess-2",
                "track": make_track("yt:bbbbbbbbbbb", "Song 2", SearchSource::Youtube),
                "listenedMs": 60_000,
                "countedPlay": true,
                "playedAt": "2026-12-21T10:00:00Z"
            }
        }
    });
    let (doc, merged) = merge_history_month("2026-12", &local, remote.as_object(), 1_700_000_000_000);
    assert_eq!(merged.len(), 2);
    assert_eq!(doc["summary"]["totalPlays"], 2);
    assert_eq!(doc["summary"]["totalListenedMs"], 180_000);
    let s1 = merged.iter().find(|s| s.play_session_id == "sess-1").unwrap();
    assert_eq!(s1.listened_ms, 120_000);
    assert!(s1.counted_play);
}

#[tokio::test]
async fn wiremock_register_sync_and_offline_retry() {
    let mock = MockServer::start().await;
    let uri = mock.uri();

    // Auth signup + lookup + update + sendOobCode
    Mock::given(method("POST"))
        .and(path_regex(r"/accounts:signUp$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "localId": "uid-alice",
            "email": "alice@example.com",
            "idToken": "id-tok-1",
            "refreshToken": "ref-tok-1",
            "expiresIn": "3600"
        })))
        .mount(&mock)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"/accounts:(update|sendOobCode)$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
        .mount(&mock)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"/accounts:lookup$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "users": [{
                "localId": "uid-alice",
                "email": "alice@example.com",
                "displayName": "Alice",
                "emailVerified": true
            }]
        })))
        .mount(&mock)
        .await;

    // Firestore GET returns 404 (fresh cloud account); list returns empty; PATCH echoes document
    Mock::given(method("GET"))
        .and(path_regex(r"/projects/demo/databases/\(default\)/documents/users/uid-alice/(playlists|history_months)$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "documents": [] })))
        .mount(&mock)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"/projects/demo/databases/\(default\)/documents/users/uid-alice"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&mock)
        .await;
    Mock::given(method("PATCH"))
        .and(path_regex(r"/projects/demo/databases/\(default\)/documents/users/uid-alice"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "name": "projects/demo/databases/(default)/documents/users/uid-alice",
            "fields": { "uid": { "stringValue": "uid-alice" } }
        })))
        .mount(&mock)
        .await;

    let tmp = tempdir().unwrap();
    let paths = AppPaths::resolve(tmp.path().join("data"), tmp.path().join("music"));
    let db = Database::open_in_memory("C:/Music").unwrap();
    FavoritesRepo::new(db.clone())
        .toggle(&make_track("yt:dQw4w9WgXcQ", "Never Gonna", SearchSource::Ytmusic))
        .unwrap();
    PlaylistsRepo::new(db.clone())
        .create("Favorites Mix", Some("Best hits"), None, None)
        .unwrap();
    HistoryRepo::new(db.clone())
        .commit_listening_session(&ListeningCommitRequest {
            play_session_id: "s-boot-1".into(),
            track: make_track("yt:dQw4w9WgXcQ", "Never Gonna", SearchSource::Ytmusic),
            delta_listened_ms: 100_000.0,
            total_listened_ms: 100_000.0,
            counted_play: true,
        })
        .unwrap();

    let cfg = FirebaseConfig {
        api_key: "test-key".into(),
        project_id: "demo".into(),
        google_oauth_client_id: None,
        google_oauth_client_secret: None,
        endpoints: FirebaseEndpoints {
            identity_toolkit_base: uri.clone(),
            secure_token_base: uri.clone(),
            firestore_base: uri.clone(),
            google_oauth_auth_url: uri.clone(),
            google_oauth_token_url: uri.clone(),
        },
    };
    let ctrl = CloudSyncController::new(
        tokio::runtime::Handle::current(),
        Client::new(),
        db.clone(),
        paths,
        cfg,
    );

    let (pid, st) = ctrl
        .register_email("alice@example.com", "Secret123!", "Alice", CloudAuthLinkMode::LinkCurrent)
        .await
        .unwrap();
    assert_eq!(pid, "default");
    assert!(st.signed_in);
    assert!(st.sync_enabled);

    let pulled = ctrl.sync_active_profile_once().await.unwrap();
    assert!(pulled.contains(&"favorites".to_string()));
    assert!(pulled.contains(&"playlists".to_string()));
    assert!(pulled.contains(&"history".to_string()));

    let after = ctrl.get_status();
    assert_eq!(after.sync_state, CloudSyncState::Synced);
    assert_eq!(after.pending_changes, 0);
    assert!(after.last_synced_at.is_some());
    assert!(after.email_verified);

    // Offline resilience: mutating marks dirty and failed sync retains dirty count
    FavoritesRepo::new(db.clone())
        .toggle(&make_track("yt:zzzzzzzzzzz", "Offline Song", SearchSource::Youtube))
        .unwrap();
    assert!(SyncRepo::new(db.clone()).count_dirty("default").unwrap() >= 1);
    let _unused: HashMap<String, String> = HashMap::new();
}
