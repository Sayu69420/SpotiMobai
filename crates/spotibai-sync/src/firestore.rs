use reqwest::Client;
use serde_json::{Map, Value};
use crate::error::{SyncError, SyncResult};
use crate::firestore_value::{fs_fields_to_json_obj, json_obj_to_fs_fields};

#[derive(Debug, Clone)]
pub struct FirestoreDoc {
    pub id: String,
    pub data: Map<String, Value>,
    pub update_time: Option<String>,
}

#[derive(Clone)]
pub struct FirestoreClient {
    http: Client,
    base_url: String,
    project_id: String,
}

impl FirestoreClient {
    pub fn new(http: Client, base_url: impl Into<String>, project_id: impl Into<String>) -> Self {
        Self {
            http,
            base_url: base_url.into().trim_end_matches('/').to_string(),
            project_id: project_id.into(),
        }
    }

    fn docs_root(&self) -> String {
        format!(
            "{}/projects/{}/databases/(default)/documents",
            self.base_url, self.project_id
        )
    }

    fn parse_doc(raw: &Value) -> Option<FirestoreDoc> {
        let name = raw.get("name").and_then(Value::as_str)?;
        let id = name.rsplit('/').next()?.to_string();
        let fields = raw
            .get("fields")
            .and_then(Value::as_object)
            .map(fs_fields_to_json_obj)
            .unwrap_or_default();
        let update_time = raw
            .get("updateTime")
            .and_then(Value::as_str)
            .map(str::to_string);
        Some(FirestoreDoc { id, data: fields, update_time })
    }

    pub async fn get_document(&self, id_token: &str, doc_path: &str) -> SyncResult<Option<FirestoreDoc>> {
        let url = format!("{}/{}", self.docs_root(), doc_path.trim_start_matches('/'));
        let resp = self
            .http
            .get(&url)
            .bearer_auth(id_token)
            .send()
            .await
            .map_err(|e| SyncError::Network(e.to_string()))?;
        let status = resp.status().as_u16();
        if status == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(SyncError::Firestore { status, message: text });
        }
        let raw: Value = resp
            .json()
            .await
            .map_err(|e| SyncError::Firestore { status, message: e.to_string() })?;
        Ok(Self::parse_doc(&raw))
    }

    pub async fn patch_document(
        &self,
        id_token: &str,
        doc_path: &str,
        data: &Map<String, Value>,
    ) -> SyncResult<FirestoreDoc> {
        let url = format!("{}/{}", self.docs_root(), doc_path.trim_start_matches('/'));
        let body = serde_json::json!({ "fields": json_obj_to_fs_fields(data) });
        let resp = self
            .http
            .patch(&url)
            .bearer_auth(id_token)
            .json(&body)
            .send()
            .await
            .map_err(|e| SyncError::Network(e.to_string()))?;
        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(SyncError::Firestore { status, message: text });
        }
        let raw: Value = resp
            .json()
            .await
            .map_err(|e| SyncError::Firestore { status, message: e.to_string() })?;
        Self::parse_doc(&raw).ok_or_else(|| SyncError::Firestore {
            status,
            message: "Malformed Firestore document response".into(),
        })
    }

    pub async fn delete_document(&self, id_token: &str, doc_path: &str) -> SyncResult<()> {
        let url = format!("{}/{}", self.docs_root(), doc_path.trim_start_matches('/'));
        let resp = self
            .http
            .delete(&url)
            .bearer_auth(id_token)
            .send()
            .await
            .map_err(|e| SyncError::Network(e.to_string()))?;
        let status = resp.status().as_u16();
        if status == 404 || resp.status().is_success() {
            return Ok(());
        }
        let text = resp.text().await.unwrap_or_default();
        Err(SyncError::Firestore { status, message: text })
    }

    pub async fn list_documents(
        &self,
        id_token: &str,
        collection_path: &str,
    ) -> SyncResult<Vec<FirestoreDoc>> {
        let mut docs = Vec::new();
        let mut page_token: Option<String> = None;
        loop {
            let mut url = reqwest::Url::parse(&format!(
                "{}/{}",
                self.docs_root(),
                collection_path.trim_start_matches('/')
            ))
            .map_err(|e| SyncError::Firestore { status: 0, message: e.to_string() })?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("pageSize", "100");
                if let Some(ref tok) = page_token {
                    pairs.append_pair("pageToken", tok);
                }
            }
            let resp = self
                .http
                .get(url)
                .bearer_auth(id_token)
                .send()
                .await
                .map_err(|e| SyncError::Network(e.to_string()))?;
            let status = resp.status().as_u16();
            if status == 404 {
                return Ok(docs);
            }
            if !resp.status().is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(SyncError::Firestore { status, message: text });
            }
            let raw: Value = resp
                .json()
                .await
                .map_err(|e| SyncError::Firestore { status, message: e.to_string() })?;
            if let Some(arr) = raw.get("documents").and_then(Value::as_array) {
                for item in arr {
                    if let Some(d) = Self::parse_doc(item) {
                        docs.push(d);
                    }
                }
            }
            page_token = raw
                .get("nextPageToken")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if page_token.is_none() {
                break;
            }
        }
        Ok(docs)
    }
}
