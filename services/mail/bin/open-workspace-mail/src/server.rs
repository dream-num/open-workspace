//! Axum `/internal/v1/*` HTTP / UDS / mTLS server, constant-time bearer auth,
//! HTTP Range blob streaming, SSE `/events`, and `SubmissionSink` bridge.

use async_trait::async_trait;
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use bytes::Bytes;
use chrono::Utc;
use futures_util::{stream, StreamExt};
use open_workspace_mail_cluster::ClusterBus;
use open_workspace_mail_imap::{MailboxSignal, SubmissionSink};
use open_workspace_mail_mime::{build_rfc5322, BuildMessageInput, MimeLimits};
use open_workspace_mail_model::api::{
    BlobUploadResponse, CreateFolderRequest, CreateMailboxRequest, DeliverySearchItem,
    DeliverySearchQuery, DeliverySearchResponse, DkimRotateRequest, DomainProvisionRequest,
    ImportAppendRequest, ImportAppendResponse, InboundReceiveRequest, LabelRequest, MarkRequest,
    MoveRequest, OwnSendRequest, PatchMailboxRequest, RenameFolderRequest, SeedWelcomeRequest,
    SetAliasRequest, SetSignatureRequest, SetVacationRequest, StarRequest,
};
use open_workspace_mail_model::bus::{ArrivedEvent, ModseqEvent, QueueWakeEvent};
use open_workspace_mail_model::events::MailEventSink;
use open_workspace_mail_model::gateway::OutboundRelayPolicy;
use open_workspace_mail_model::{
    DeliveryStatus, EmailAddress, ErrorBody, ErrorCode, FolderRole, HealthResponse, MailError,
    MailSearchQuery, MailboxKind, OutboxState, OutgoingDraft, ReportedDelivery, SendOutcome,
    SendRequest, REQUIRED_MIGRATION_ID,
};
use open_workspace_mail_search::SearchBackend;
use open_workspace_mail_smtp_in::{InboundIngestInput, SmtpInServer};
use open_workspace_mail_smtp_out::{OutboxWorker, SmtpRelayConfig};
use open_workspace_mail_store::{DbPool, IngestMessageInput, MailStore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::sync::{broadcast, mpsc, watch};

const MAX_BLOB_UPLOAD_BYTES: usize = 52 * 1024 * 1024;

/// Unified event sink broadcasting to local `signal_tx` / `wake_tx` and optional Valkey `ClusterBus`.
pub struct HybridEventSink {
    signal_tx: broadcast::Sender<MailboxSignal>,
    wake_tx: mpsc::Sender<()>,
    cluster: Option<ClusterBus>,
}

impl HybridEventSink {
    pub fn new(
        signal_tx: broadcast::Sender<MailboxSignal>,
        wake_tx: mpsc::Sender<()>,
        cluster: Option<ClusterBus>,
    ) -> Self {
        Self {
            signal_tx,
            wake_tx,
            cluster,
        }
    }
}

#[async_trait]
impl MailEventSink for HybridEventSink {
    async fn publish_arrived(
        &self,
        workspace_id: &str,
        event: &ArrivedEvent,
    ) -> Result<(), MailError> {
        let _ = self.signal_tx.send(MailboxSignal::Arrived {
            mailbox_id: event.mailbox_id.clone(),
            modseq: event.modseq,
        });
        if let Some(ref bus) = self.cluster {
            if let Err(e) = bus.publish_arrived(workspace_id, event).await {
                tracing::warn!(error = %e, "Cluster publish_arrived failed");
            }
        }
        Ok(())
    }

    async fn publish_modseq(&self, mailbox_id: &str, event: &ModseqEvent) -> Result<(), MailError> {
        let _ = self.signal_tx.send(MailboxSignal::Modseq {
            mailbox_id: mailbox_id.to_string(),
            folder_ids: event.folder_ids.clone(),
            modseq: event.modseq,
        });
        if let Some(ref bus) = self.cluster {
            if let Err(e) = bus.publish_modseq(mailbox_id, event).await {
                tracing::warn!(error = %e, "Cluster publish_modseq failed");
            }
        }
        Ok(())
    }

    async fn publish_queue_wake(&self, event: &QueueWakeEvent) -> Result<(), MailError> {
        let _ = self.wake_tx.try_send(());
        if let Some(ref bus) = self.cluster {
            if let Err(e) = bus.publish_queue_wake(event).await {
                tracing::warn!(error = %e, "Cluster publish_queue_wake failed");
            }
        }
        Ok(())
    }
}

/// Bridges `open-workspace-mail-imap::SubmissionSink` directly to `OutboxWorker`.
pub struct OutboxSubmissionBridge {
    worker: Arc<OutboxWorker>,
    wake_tx: mpsc::Sender<()>,
}

impl OutboxSubmissionBridge {
    pub fn new(worker: Arc<OutboxWorker>, wake_tx: mpsc::Sender<()>) -> Self {
        Self { worker, wake_tx }
    }
}

#[async_trait]
impl SubmissionSink for OutboxSubmissionBridge {
    async fn submit_raw_submission(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        mail_from: &str,
        rcpt_to: &[String],
        raw: &[u8],
        relay_override: Option<OutboundRelayPolicy>,
    ) -> Result<SendOutcome, MailError> {
        let relay = relay_override.and_then(|p| SmtpRelayConfig::from_policy(&p));
        let res = self
            .worker
            .submit_raw_submission(workspace_id, mailbox_id, mail_from, rcpt_to, raw, relay)
            .await?;
        let _ = self.wake_tx.try_send(());
        Ok(res)
    }
}

#[derive(Clone)]
pub struct AppState {
    pub mode: String,
    pub db_kind: String,
    pub storage_kind: String,
    pub internal_secret: Option<String>,
    pub store: Arc<MailStore>,
    pub search: Arc<dyn SearchBackend>,
    pub outbox: Arc<OutboxWorker>,
    pub smtp_in: Arc<SmtpInServer>,
    pub cluster: Option<ClusterBus>,
    pub signal_tx: broadcast::Sender<MailboxSignal>,
    pub shutdown: watch::Receiver<bool>,
    pub wake_tx: mpsc::Sender<()>,
    pub mime_limits: MimeLimits,
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/internal/v1/healthz", get(healthz))
        .route(
            "/internal/v1/domains",
            get(list_domains).post(provision_domain),
        )
        .route("/internal/v1/domains/{domain}/dkim", get(get_dkim))
        .route(
            "/internal/v1/domains/{domain}/dkim/rotate",
            post(rotate_dkim),
        )
        .route(
            "/internal/v1/mailboxes",
            get(list_mailboxes).post(create_mailbox),
        )
        .route(
            "/internal/v1/mailboxes/{id}",
            patch(patch_mailbox).delete(delete_mailbox),
        )
        .route("/internal/v1/mailboxes/{id}/aliases", put(set_alias))
        .route(
            "/internal/v1/mailboxes/{id}/retained-access",
            get(get_retained_access),
        )
        .route("/internal/v1/mailboxes/{id}/folders", get(list_folders))
        .route("/internal/v1/mailboxes/{id}/labels", post(create_label))
        .route(
            "/internal/v1/mailboxes/{id}/labels/{folderId}",
            patch(rename_label).delete(delete_label),
        )
        .route("/internal/v1/mailboxes/{id}/messages", get(list_messages))
        .route("/internal/v1/mailboxes/{id}/search", get(search_messages))
        .route(
            "/internal/v1/mailboxes/{id}/search/details",
            post(search_details),
        )
        .route(
            "/internal/v1/mailboxes/{id}/threads/{threadId}",
            get(get_thread),
        )
        .route(
            "/internal/v1/mailboxes/{id}/messages/{messageId}",
            get(get_message),
        )
        .route(
            "/internal/v1/mailboxes/{id}/messages/{messageId}/raw",
            get(get_raw_message),
        )
        .route("/internal/v1/blobs", post(upload_blob))
        .route("/internal/v1/blobs/{blobId}", get(download_blob))
        .route(
            "/internal/v1/mailboxes/{id}/blobs/{blobId}",
            get(download_mailbox_blob),
        )
        .route(
            "/internal/v1/mailboxes/{id}/messages/mark",
            post(mark_messages),
        )
        .route(
            "/internal/v1/mailboxes/{id}/messages/star",
            post(star_messages),
        )
        .route(
            "/internal/v1/mailboxes/{id}/messages/label",
            post(label_messages),
        )
        .route(
            "/internal/v1/mailboxes/{id}/messages/move",
            post(move_messages),
        )
        .route("/internal/v1/mailboxes/{id}/drafts", put(save_draft_new))
        .route(
            "/internal/v1/mailboxes/{id}/drafts/{draftId}",
            put(save_draft_existing).delete(discard_draft),
        )
        .route("/internal/v1/mailboxes/{id}/send", post(send_message))
        .route("/internal/v1/outbound/send", post(outbound_send))
        .route("/internal/v1/mailboxes/{id}/welcome", post(seed_welcome))
        .route("/internal/v1/mailboxes/{id}/import", post(import_append))
        .route("/internal/v1/inbound/receive", post(inbound_receive))
        .route("/internal/v1/delivery", get(get_delivery))
        .route(
            "/internal/v1/mailboxes/{id}/signature",
            get(get_signature).put(put_signature),
        )
        .route(
            "/internal/v1/mailboxes/{id}/vacation",
            get(get_vacation).put(put_vacation),
        )
        .route("/internal/v1/mailboxes/{id}/events", get(sse_events))
        .layer(DefaultBodyLimit::max(MAX_BLOB_UPLOAD_BYTES))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            bearer_auth_mw,
        ))
        .with_state(state)
}

async fn bearer_auth_mw(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    if let Some(ref expected) = state.internal_secret {
        let provided = req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(extract_bearer_token);
        let authorized = match provided {
            Some(tok) => {
                let d1 = Sha256::digest(tok.as_bytes());
                let d2 = Sha256::digest(expected.as_bytes());
                bool::from(d1.ct_eq(&d2))
            }
            None => false,
        };
        if !authorized {
            let mut err = MailError::new(
                ErrorCode::Unauthenticated,
                "Valid internal bearer secret required.",
            );
            err.retryable = Some(false);
            return ApiError(err).into_response();
        }
    }
    next.run(req).await
}

fn extract_bearer_token(header_val: &str) -> Option<&str> {
    let trimmed = header_val.trim();
    let (scheme, token) = trimmed.split_once(char::is_whitespace)?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let tok = token.trim();
    if tok.is_empty() {
        None
    } else {
        Some(tok)
    }
}

struct ApiError(MailError);

impl From<MailError> for ApiError {
    fn from(value: MailError) -> Self {
        Self(value)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.0.code.http_status())
            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let body: ErrorBody = self.0.to_body();
        (status, Json(body)).into_response()
    }
}

fn workspace_from_headers(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-workspace-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn require_workspace(explicit: Option<&str>, headers: &HeaderMap) -> Result<String, ApiError> {
    explicit
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| workspace_from_headers(headers))
        .ok_or_else(|| {
            ApiError(MailError::new(
                ErrorCode::InvalidInput,
                "workspaceId query parameter or X-Workspace-Id header is required.",
            ))
        })
}

async fn healthz(State(state): State<Arc<AppState>>) -> Response {
    let db_ok = state.store.db().ping().await.is_ok();
    let storage_ok = state.store.blobs().ping().await.is_ok();
    let (bus_label, bus_ok) = match state.cluster {
        Some(ref bus) => {
            let ping_ok = bus.ping().await.is_ok();
            (bus.state_label().to_string(), ping_ok)
        }
        None => ("memory".to_string(), true),
    };
    let ok = db_ok && storage_ok && bus_ok;
    let payload = HealthResponse {
        ok,
        mode: state.mode.clone(),
        db: state.db_kind.clone(),
        storage: state.storage_kind.clone(),
        bus: bus_label,
        schema_version: REQUIRED_MIGRATION_ID,
    };
    let status = if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(payload)).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceQuery {
    workspace_id: Option<String>,
}

async fn list_domains(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(q.workspace_id.as_deref(), &headers)?;
    let domains = state.store.list_domains(&ws).await?;
    Ok(Json(serde_json::json!({ "domains": domains })))
}

async fn provision_domain(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(mut req): Json<DomainProvisionRequest>,
) -> Result<
    (
        StatusCode,
        Json<open_workspace_mail_model::api::DomainProvisionResponse>,
    ),
    ApiError,
> {
    if req.workspace_id.trim().is_empty() {
        req.workspace_id = require_workspace(None, &headers)?;
    }
    let res = state.store.provision_domain(&req).await?;
    if let Some(ref bus) = state.cluster {
        bus.subscribe_workspace(&req.workspace_id);
    }
    Ok((StatusCode::CREATED, Json(res)))
}

async fn get_dkim(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(domain): Path<String>,
    Query(q): Query<WorkspaceQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(q.workspace_id.as_deref(), &headers)?;
    let records = state.store.get_dkim_records(&ws, &domain).await?;
    Ok(Json(serde_json::json!({ "records": records })))
}

async fn rotate_dkim(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(domain): Path<String>,
    Query(q): Query<WorkspaceQuery>,
    Json(req): Json<DkimRotateRequest>,
) -> Result<Json<open_workspace_mail_model::api::DkimRotateResponse>, ApiError> {
    let ws = require_workspace(q.workspace_id.as_deref(), &headers)?;
    let res = state.store.rotate_dkim(&ws, &domain, &req).await?;
    Ok(Json(res))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListMailboxesQuery {
    workspace_id: Option<String>,
    address: Option<String>,
    kind: Option<String>,
}

fn parse_mailbox_kind(raw: Option<&str>) -> Result<Option<MailboxKind>, ApiError> {
    let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    match val.to_ascii_lowercase().as_str() {
        "personal" => Ok(Some(MailboxKind::Personal)),
        "shared" => Ok(Some(MailboxKind::Shared)),
        "org_sender" | "organization-sender" => Ok(Some(MailboxKind::OrgSender)),
        other => Err(ApiError(MailError::new(
            ErrorCode::InvalidInput,
            format!("Invalid mailbox kind: {other}"),
        ))),
    }
}

async fn list_mailboxes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<ListMailboxesQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(q.workspace_id.as_deref(), &headers)?;
    let kind = parse_mailbox_kind(q.kind.as_deref())?;
    let mailboxes = state
        .store
        .list_mailboxes(&ws, q.address.as_deref(), kind)
        .await?;
    Ok(Json(serde_json::json!({ "mailboxes": mailboxes })))
}

async fn create_mailbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(mut req): Json<CreateMailboxRequest>,
) -> Result<
    (
        StatusCode,
        Json<open_workspace_mail_model::api::MailboxRecord>,
    ),
    ApiError,
> {
    if req.workspace_id.trim().is_empty() {
        req.workspace_id = require_workspace(None, &headers)?;
    }
    let mbx = state.store.create_mailbox(&req).await?;
    if let Some(ref bus) = state.cluster {
        bus.subscribe_mailbox(&mbx.id);
        bus.subscribe_workspace(&mbx.workspace_id);
    }
    Ok((StatusCode::CREATED, Json(mbx)))
}

async fn patch_mailbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<PatchMailboxRequest>,
) -> Result<Json<open_workspace_mail_model::api::MailboxRecord>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let mbx = state.store.patch_mailbox(&ws, &id, &req).await?;
    Ok(Json(mbx))
}

#[derive(Deserialize)]
struct DeleteMailboxQuery {
    hard: Option<bool>,
}

async fn delete_mailbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<DeleteMailboxQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    state
        .store
        .delete_mailbox(&ws, &id, q.hard.unwrap_or(false))
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn set_alias(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<SetAliasRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    state
        .store
        .set_alias(&ws, &id, &req.alias, req.present)
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
struct RetainedQuery {
    via: Option<String>,
}

async fn get_retained_access(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<RetainedQuery>,
) -> Result<Json<open_workspace_mail_model::api::RetainedAccessResponse>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let res = state.store.check_retained_access(&ws, &id).await?;
    if let Some(via) = q.via.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if state
            .store
            .get_mailbox_by_address(&ws, via)
            .await?
            .is_none()
        {
            return Ok(Json(
                open_workspace_mail_model::api::RetainedAccessResponse {
                    readable: false,
                    ..res
                },
            ));
        }
    }
    Ok(Json(res))
}

async fn list_folders(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let mbx = state
        .store
        .get_mailbox_by_id(&ws, &id)
        .await?
        .ok_or_else(|| ApiError(MailError::new(ErrorCode::NotFound, "Mailbox not found.")))?;
    let folders = state.store.list_folders(&ws, &id).await?;
    Ok(Json(serde_json::json!({
        "folders": folders,
        "modseq": mbx.modseq,
    })))
}

async fn create_label(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<CreateFolderRequest>,
) -> Result<
    (
        StatusCode,
        Json<open_workspace_mail_model::api::FolderRecord>,
    ),
    ApiError,
> {
    let ws = require_workspace(None, &headers)?;
    let folder = state.store.create_label_folder(&ws, &id, &req).await?;
    Ok((StatusCode::CREATED, Json(folder)))
}

async fn rename_label(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, folder_id)): Path<(String, String)>,
    Json(req): Json<RenameFolderRequest>,
) -> Result<Json<open_workspace_mail_model::api::FolderRecord>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let folder = state
        .store
        .rename_label_folder(&ws, &id, &folder_id, &req)
        .await?;
    Ok(Json(folder))
}

async fn delete_label(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, folder_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    state
        .store
        .delete_label_folder(&ws, &id, &folder_id)
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
struct ListMessagesQuery {
    folder: Option<String>,
    role: Option<String>,
    label: Option<String>,
    limit: Option<u32>,
    position: Option<u32>,
}

fn parse_folder_role(raw: Option<&str>) -> Result<Option<FolderRole>, ApiError> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    match s.to_ascii_lowercase().as_str() {
        "inbox" => Ok(Some(FolderRole::Inbox)),
        "sent" => Ok(Some(FolderRole::Sent)),
        "drafts" => Ok(Some(FolderRole::Drafts)),
        "archive" => Ok(Some(FolderRole::Archive)),
        "spam" => Ok(Some(FolderRole::Spam)),
        "trash" => Ok(Some(FolderRole::Trash)),
        other => Err(ApiError(MailError::new(
            ErrorCode::InvalidInput,
            format!("Invalid folder role: {other}"),
        ))),
    }
}

async fn list_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<ListMessagesQuery>,
) -> Result<Json<open_workspace_mail_model::MailPage>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let role = parse_folder_role(q.role.as_deref())?;
    let page = state
        .store
        .list_messages(
            &ws,
            &id,
            q.folder.as_deref(),
            role,
            q.label.as_deref(),
            q.limit.unwrap_or(50),
            q.position.unwrap_or(0),
        )
        .await?;
    Ok(Json(page))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchMessagesQuery {
    folder: Option<String>,
    from: Option<String>,
    to: Option<String>,
    subject: Option<String>,
    body: Option<String>,
    text: Option<String>,
    after: Option<i64>,
    before: Option<i64>,
    has_attachment: Option<bool>,
    label: Option<String>,
    limit: Option<u32>,
    position: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchPageResponse {
    #[serde(flatten)]
    page: open_workspace_mail_model::MailPage,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    file_link_headers: std::collections::BTreeMap<String, String>,
}

fn extract_rfc5322_header(raw: &[u8], wanted_lower: &str) -> Option<String> {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .or_else(|| raw.windows(2).position(|w| w == b"\n\n"))
        .unwrap_or(raw.len());
    let head = String::from_utf8_lossy(&raw[..header_end]);
    let mut current_name = String::new();
    let mut current_val = String::new();
    for line in head.lines() {
        let line = line.trim_end_matches('\r');
        if line.starts_with(' ') || line.starts_with('\t') {
            if !current_name.is_empty() {
                current_val.push(' ');
                current_val.push_str(line.trim());
            }
            continue;
        }
        if current_name.eq_ignore_ascii_case(wanted_lower) {
            let trimmed = current_val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
        current_name.clear();
        current_val.clear();
        if let Some((name, val)) = line.split_once(':') {
            current_name.push_str(name.trim());
            current_val.push_str(val.trim());
        }
    }
    if current_name.eq_ignore_ascii_case(wanted_lower) {
        let trimmed = current_val.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

async fn search_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<SearchMessagesQuery>,
) -> Result<Json<SearchPageResponse>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let query = MailSearchQuery {
        folder: q.folder,
        from: q.from,
        to: q.to,
        subject: q.subject,
        body: q.body,
        text: q.text,
        after: q.after,
        before: q.before,
        has_attachment: q.has_attachment,
        label: q.label,
        limit: q.limit.unwrap_or(50),
        position: q.position.unwrap_or(0),
    };
    let page = state.search.search(&ws, &id, &query).await?;
    let mut file_link_headers = std::collections::BTreeMap::new();
    for msg in &page.messages {
        if let Ok(Some(raw)) = state.store.get_raw_message(&ws, &id, &msg.id).await {
            if let Some(links) = extract_rfc5322_header(&raw, "x-open-workspace-file-links") {
                file_link_headers.insert(msg.id.clone(), links);
            }
        }
    }
    Ok(Json(SearchPageResponse {
        page,
        file_link_headers,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadQuery {
    mark_seen: Option<bool>,
}

async fn get_thread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, thread_id)): Path<(String, String)>,
    Query(q): Query<ThreadQuery>,
) -> Result<Json<open_workspace_mail_model::api::ThreadResponse>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let thread = state
        .store
        .get_thread(&ws, &id, &thread_id, q.mark_seen.unwrap_or(false))
        .await?
        .ok_or_else(|| ApiError(MailError::new(ErrorCode::NotFound, "Thread not found.")))?;
    Ok(Json(thread))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchDetails {
    message_ids: Vec<String>,
}

async fn search_details(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(request): Json<SearchDetails>,
) -> Result<Json<Vec<open_workspace_mail_store::repo::messages::SearchMessage>>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let rows = state
        .store
        .search_messages_by_id(&ws, &id, &request.message_ids)
        .await?;
    Ok(Json(rows))
}

async fn get_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, message_id)): Path<(String, String)>,
) -> Result<Json<open_workspace_mail_model::api::MessageDetail>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let msg = state
        .store
        .get_message(&ws, &id, &message_id)
        .await?
        .ok_or_else(|| ApiError(MailError::new(ErrorCode::NotFound, "Message not found.")))?;
    Ok(Json(msg))
}

async fn get_raw_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, message_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let bytes = state
        .store
        .get_raw_message(&ws, &id, &message_id)
        .await?
        .ok_or_else(|| ApiError(MailError::new(ErrorCode::NotFound, "Message not found.")))?;
    let mut resp = Response::new(Body::from(bytes));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("message/rfc822"),
    );
    Ok(resp)
}

async fn upload_blob(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<BlobUploadResponse>), ApiError> {
    let content_type = headers
        .get("x-content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("application/octet-stream")
        .to_string();
    let stored = state.store.store_blob(&content_type, &body).await?;
    Ok((
        StatusCode::CREATED,
        Json(BlobUploadResponse {
            blob_id: stored.blob_key,
            sha256: stored.sha256,
            size: stored.raw_size.max(0) as u64,
            content_type,
        }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlobQuery {
    filename: Option<String>,
    content_type: Option<String>,
}

async fn download_blob(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(blob_id): Path<String>,
    Query(q): Query<BlobQuery>,
) -> Result<Response, ApiError> {
    serve_blob(&state.store, &blob_id, &headers, &q).await
}

async fn download_mailbox_blob(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((mailbox_id, blob_id)): Path<(String, String)>,
    Query(q): Query<BlobQuery>,
) -> Result<Response, ApiError> {
    let ws = require_workspace(None, &headers)?;
    state
        .store
        .get_mailbox_by_id(&ws, &mailbox_id)
        .await?
        .ok_or_else(|| ApiError(MailError::new(ErrorCode::NotFound, "Mailbox not found.")))?;
    serve_blob(&state.store, &blob_id, &headers, &q).await
}

async fn serve_blob(
    store: &MailStore,
    blob_id: &str,
    headers: &HeaderMap,
    q: &BlobQuery,
) -> Result<Response, ApiError> {
    let (raw, _) = store.get_blob_raw(blob_id).await?;
    let total_len = raw.len() as u64;
    let content_type = q
        .content_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains('\r') && !s.contains('\n'))
        .unwrap_or("application/octet-stream");

    let range_hdr = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::trim);

    let (status, slice, content_range) = if let Some(range_str) = range_hdr {
        match parse_byte_range(range_str, total_len) {
            Ok((start, end)) => {
                let s = start as usize;
                let e = (end as usize + 1).min(raw.len());
                (
                    StatusCode::PARTIAL_CONTENT,
                    raw.slice(s..e),
                    Some(format!("bytes {start}-{end}/{total_len}")),
                )
            }
            Err(()) => {
                let mut resp = Response::new(Body::empty());
                *resp.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
                if let Ok(hv) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
                    resp.headers_mut().insert(header::CONTENT_RANGE, hv);
                }
                return Ok(resp);
            }
        }
    } else {
        (StatusCode::OK, raw, None)
    };

    let mut resp = Response::new(Body::from(slice));
    *resp.status_mut() = status;
    if let Ok(hv) = HeaderValue::from_str(content_type) {
        resp.headers_mut().insert(header::CONTENT_TYPE, hv);
    }
    resp.headers_mut()
        .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some(cr) = content_range {
        if let Ok(hv) = HeaderValue::from_str(&cr) {
            resp.headers_mut().insert(header::CONTENT_RANGE, hv);
        }
    }
    if let Some(ref name) = q.filename {
        let safe_name: String = name
            .chars()
            .filter(|c| !c.is_control() && *c != '"' && *c != '\\')
            .collect();
        if !safe_name.is_empty() {
            if let Ok(hv) = HeaderValue::from_str(&format!("attachment; filename=\"{safe_name}\""))
            {
                resp.headers_mut().insert(header::CONTENT_DISPOSITION, hv);
            }
        }
    }
    Ok(resp)
}

fn parse_byte_range(raw: &str, total_len: u64) -> Result<(u64, u64), ()> {
    let spec = raw.strip_prefix("bytes=").ok_or(())?.trim();
    if spec.contains(',') {
        return Err(());
    }
    let (start_s, end_s) = spec.split_once('-').ok_or(())?;
    if total_len == 0 {
        return Err(());
    }
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let start = total_len.saturating_sub(suffix);
        return Ok((start, total_len - 1));
    }
    let start: u64 = start_s.parse().map_err(|_| ())?;
    if start >= total_len {
        return Err(());
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<u64>().map_err(|_| ())?.min(total_len - 1)
    };
    if end < start {
        return Err(());
    }
    Ok((start, end))
}

async fn mark_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<MarkRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let modseq = state.store.mark_messages(&ws, &id, &req).await?;
    Ok(Json(serde_json::json!({ "ok": true, "modseq": modseq })))
}

async fn star_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<StarRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let modseq = state.store.star_messages(&ws, &id, &req).await?;
    Ok(Json(serde_json::json!({ "ok": true, "modseq": modseq })))
}

async fn label_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<LabelRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let modseq = state.store.label_messages(&ws, &id, &req).await?;
    Ok(Json(serde_json::json!({ "ok": true, "modseq": modseq })))
}

async fn move_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<MoveRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let modseq = state.store.move_messages(&ws, &id, &req).await?;
    Ok(Json(serde_json::json!({ "ok": true, "modseq": modseq })))
}

#[derive(Deserialize)]
struct DraftQuery {
    replaces: Option<String>,
}

async fn save_draft_new(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<DraftQuery>,
    Json(draft): Json<OutgoingDraft>,
) -> Result<Json<open_workspace_mail_model::api::DraftSaveResponse>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let res = state
        .store
        .save_draft(&ws, &id, &draft, None, q.replaces.as_deref())
        .await?;
    Ok(Json(res))
}

async fn save_draft_existing(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, draft_id)): Path<(String, String)>,
    Query(q): Query<DraftQuery>,
    Json(draft): Json<OutgoingDraft>,
) -> Result<Json<open_workspace_mail_model::api::DraftSaveResponse>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let res = state
        .store
        .save_draft(&ws, &id, &draft, Some(&draft_id), q.replaces.as_deref())
        .await?;
    Ok(Json(res))
}

async fn discard_draft(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, draft_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    state.store.discard_draft(&ws, &id, &draft_id).await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn send_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<SendRequest>,
) -> Result<Json<SendOutcome>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let outcome = state.outbox.submit_send(&ws, &id, &req).await?;
    let _ = state.wake_tx.try_send(());
    Ok(Json(outcome))
}

async fn outbound_send(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(mut req): Json<OwnSendRequest>,
) -> Result<Json<SendOutcome>, ApiError> {
    if req.workspace_id.trim().is_empty() {
        req.workspace_id = require_workspace(None, &headers)?;
    }
    let outcome = state.outbox.submit_own(&req).await?;
    let _ = state.wake_tx.try_send(());
    Ok(Json(outcome))
}

async fn seed_welcome(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<SeedWelcomeRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let now_ms = Utc::now().timestamp_millis();
    let raw_bytes = build_rfc5322(&BuildMessageInput {
        message_id: req.id.clone(),
        from: req.from,
        to: vec![EmailAddress {
            email: req.address.clone(),
            name: None,
        }],
        subject: req.subject,
        text: req.text,
        language: if req.language.trim().is_empty() {
            None
        } else {
            Some(req.language)
        },
        sent_at_secs: Some(now_ms / 1_000),
        redact_bcc: true,
        ..BuildMessageInput::default()
    })?;

    let ingest = state
        .store
        .ingest_message(IngestMessageInput {
            workspace_id: ws,
            mailbox_id: id,
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes,
            idempotency_key: Some(format!("welcome:{}", req.id)),
            received_at: now_ms,
            is_seen: false,
            is_flagged: false,
            is_draft: false,
            is_answered: false,
            ai_generated: false,
            label_ids: Vec::new(),
            limits: state.mime_limits,
        })
        .await?;

    Ok(Json(serde_json::json!({ "messageId": ingest.message_id })))
}

async fn import_append(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ImportAppendRequest>,
) -> Result<Json<ImportAppendResponse>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let raw_bytes = BASE64_STANDARD
        .decode(req.raw_bytes_base64.trim())
        .map_err(|e| {
            ApiError(MailError::new(
                ErrorCode::InvalidInput,
                format!("Invalid base64 in rawBytesBase64: {e}"),
            ))
        })?;

    let folder_id = if req.folder_role.is_none() {
        if let Some(ref name) = req.folder_name {
            let clean = name.trim();
            let folders = state.store.list_folders(&ws, &id).await?;
            if let Some(found) = folders
                .iter()
                .find(|f| f.role.is_none() && f.name.eq_ignore_ascii_case(clean))
            {
                Some(found.id.clone())
            } else {
                let created = state
                    .store
                    .create_label_folder(
                        &ws,
                        &id,
                        &CreateFolderRequest {
                            name: clean.to_string(),
                            role: None,
                            parent_id: None,
                        },
                    )
                    .await?;
                Some(created.id)
            }
        } else {
            None
        }
    } else {
        None
    };

    let folder_role = if folder_id.is_some() {
        None
    } else {
        Some(req.folder_role.unwrap_or(FolderRole::Inbox))
    };

    let mut is_seen = false;
    let mut is_flagged = false;
    let mut is_draft = false;
    let mut is_answered = false;
    for flag in &req.flags {
        match flag.trim().to_ascii_lowercase().as_str() {
            "\\seen" | "$seen" => is_seen = true,
            "\\flagged" | "$flagged" => is_flagged = true,
            "\\draft" | "$draft" => is_draft = true,
            "\\answered" | "$answered" => is_answered = true,
            _ => {}
        }
    }

    let received_at = req
        .internal_date_ms
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let ingest = state
        .store
        .ingest_message(IngestMessageInput {
            workspace_id: ws,
            mailbox_id: id,
            folder_role,
            folder_id,
            raw_bytes,
            idempotency_key: None,
            received_at,
            is_seen,
            is_flagged,
            is_draft,
            is_answered,
            ai_generated: false,
            label_ids: Vec::new(),
            limits: state.mime_limits,
        })
        .await?;

    Ok(Json(ImportAppendResponse {
        message_id: ingest.message_id,
        folder_id: ingest.folder_id,
        imap_uid: ingest.imap_uid,
        duplicate: ingest.duplicate,
    }))
}

async fn inbound_receive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<InboundReceiveRequest>,
) -> Result<Json<open_workspace_mail_model::api::InboundReceiveResponse>, ApiError> {
    let ws = if req.workspace_id.trim().is_empty() {
        workspace_from_headers(&headers)
    } else {
        Some(req.workspace_id.clone())
    };
    let raw_bytes = if let Some(ref b64) = req.raw_base64 {
        BASE64_STANDARD.decode(b64.trim()).map_err(|e| {
            ApiError(MailError::new(
                ErrorCode::InvalidInput,
                format!("Invalid base64 in rawBase64: {e}"),
            ))
        })?
    } else if let Some(ref blob_id) = req.raw_blob_id {
        let (bytes, _) = state.store.get_blob_raw(blob_id).await?;
        bytes.to_vec()
    } else {
        return Err(ApiError(MailError::new(
            ErrorCode::InvalidInput,
            "Either rawBase64 or rawBlobId is required.",
        )));
    };
    let sender_ip = req
        .sender_ip
        .as_deref()
        .and_then(|s| s.trim().parse::<IpAddr>().ok());

    let res = state
        .smtp_in
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: ws,
            address: req.address,
            raw_bytes,
            sender_ip,
            helo_domain: None,
            mail_from: None,
            pre_resolved_route: None,
            skip_auth_checks: true,
        })
        .await?;
    Ok(Json(res))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeliveryQueryParams {
    workspace_id: Option<String>,
    sender: Option<String>,
    recipient: Option<String>,
    message_id: Option<String>,
    send_id: Option<String>,
    after: Option<i64>,
    before: Option<i64>,
    limit: Option<u32>,
    cursor: Option<String>,
}

async fn get_delivery(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<DeliveryQueryParams>,
) -> Result<Json<DeliverySearchResponse>, ApiError> {
    let ws = require_workspace(q.workspace_id.as_deref(), &headers)?;
    let query = DeliverySearchQuery {
        workspace_id: ws.clone(),
        sender: q.sender,
        recipient: q.recipient,
        message_id: q.message_id,
        send_id: q.send_id.clone(),
        after: q.after,
        before: q.before,
        limit: q.limit,
        cursor: q.cursor,
    };
    let mut res = state.store.search_delivery(&query).await?;

    // If queried by sendId (which may be a queue_id or a local-only send recorded in mail_delivery_events),
    // merge/enrich from mail_delivery_events so local + external recipients are both returned.
    if let Some(ref sid) = q.send_id {
        let events = fetch_delivery_events_for_send(state.store.db(), &ws, sid).await?;
        if !events.is_empty() {
            if res.items.is_empty() {
                let mut recipients_map: HashMap<String, ReportedDelivery> = HashMap::new();
                let mut order = Vec::new();
                let mut rfc_id = String::new();
                let mut min_ts = i64::MAX;
                let mut max_ts = 0i64;
                for ev in events {
                    if rfc_id.is_empty() {
                        rfc_id = ev.rfc_message_id;
                    }
                    min_ts = min_ts.min(ev.created_at);
                    max_ts = max_ts.max(ev.created_at);
                    let key = ev.recipient.to_ascii_lowercase();
                    if !recipients_map.contains_key(&key) {
                        order.push(key.clone());
                    }
                    recipients_map.insert(
                        key.clone(),
                        ReportedDelivery {
                            recipient: key,
                            status: ev.status,
                            reason: ev.smtp_reply,
                            tries: Some(ev.attempt),
                            next_at: None,
                            queue: ev.queue_id,
                            host: ev.remote_host,
                        },
                    );
                }
                let recipients: Vec<ReportedDelivery> = order
                    .into_iter()
                    .filter_map(|k| recipients_map.remove(&k))
                    .collect();
                let outbox_state = if recipients.iter().all(|r| {
                    matches!(
                        r.status,
                        DeliveryStatus::Delivered | DeliveryStatus::Accepted
                    )
                }) {
                    OutboxState::Accepted
                } else if recipients
                    .iter()
                    .all(|r| matches!(r.status, DeliveryStatus::Bounced))
                {
                    OutboxState::Bounced
                } else {
                    OutboxState::Queued
                };
                res.items.push(DeliverySearchItem {
                    send_id: sid.clone(),
                    queue_id: sid.clone(),
                    message_id: rfc_id,
                    sender: String::new(),
                    recipients,
                    state: outbox_state,
                    created_at: if min_ts == i64::MAX { 0 } else { min_ts },
                    updated_at: max_ts,
                });
            } else {
                let mut existing: HashSet<String> = HashSet::new();
                for item in &res.items {
                    for r in &item.recipients {
                        existing.insert(r.recipient.to_ascii_lowercase());
                    }
                }
                let mut missing_map: HashMap<String, ReportedDelivery> = HashMap::new();
                let mut missing_order: Vec<String> = Vec::new();
                for ev in events {
                    let key = ev.recipient.to_ascii_lowercase();
                    if existing.contains(&key) {
                        continue;
                    }
                    if !missing_map.contains_key(&key) {
                        missing_order.push(key.clone());
                    }
                    missing_map.insert(
                        key.clone(),
                        ReportedDelivery {
                            recipient: key,
                            status: ev.status,
                            reason: ev.smtp_reply,
                            tries: Some(ev.attempt),
                            next_at: None,
                            queue: ev.queue_id,
                            host: ev.remote_host,
                        },
                    );
                }
                for key in missing_order {
                    if let Some(rep) = missing_map.remove(&key) {
                        res.items[0].recipients.push(rep);
                    }
                }
            }
        }
    }

    Ok(Json(res))
}

struct DeliveryEventRow {
    queue_id: Option<String>,
    rfc_message_id: String,
    recipient: String,
    status: DeliveryStatus,
    smtp_reply: Option<String>,
    remote_host: Option<String>,
    attempt: u32,
    created_at: i64,
}

async fn fetch_delivery_events_for_send(
    db: &DbPool,
    workspace_id: &str,
    send_or_queue_id: &str,
) -> Result<Vec<DeliveryEventRow>, MailError> {
    let sql_sqlite = "SELECT queue_id, rfc_message_id, recipient, status, smtp_reply, remote_host, attempt, created_at
                      FROM mail_delivery_events
                      WHERE workspace_id = $1 AND (send_id = $2 OR queue_id = $2)
                      ORDER BY created_at ASC";
    let sql_pg = "SELECT queue_id, rfc_message_id, recipient, status, smtp_reply, remote_host, attempt::BIGINT AS attempt, created_at
                  FROM mail_delivery_events
                  WHERE workspace_id = $1 AND (send_id = $2 OR queue_id = $2)
                  ORDER BY created_at ASC";
    let rows = match db {
        DbPool::Sqlite(pool) => sqlx::query(sql_sqlite)
            .bind(workspace_id)
            .bind(send_or_queue_id)
            .fetch_all(pool)
            .await
            .map_err(|e| MailError::new(ErrorCode::Internal, format!("Database error: {e}")))?
            .into_iter()
            .map(|r| DeliveryEventRow {
                queue_id: r.get("queue_id"),
                rfc_message_id: r.get("rfc_message_id"),
                recipient: r.get("recipient"),
                status: parse_delivery_status(r.get::<String, _>("status").as_str()),
                smtp_reply: r.get("smtp_reply"),
                remote_host: r.get("remote_host"),
                attempt: r.get::<i64, _>("attempt").max(0) as u32,
                created_at: r.get("created_at"),
            })
            .collect(),
        DbPool::Postgres(pool) => sqlx::query(sql_pg)
            .bind(workspace_id)
            .bind(send_or_queue_id)
            .fetch_all(pool)
            .await
            .map_err(|e| MailError::new(ErrorCode::Internal, format!("Database error: {e}")))?
            .into_iter()
            .map(|r| DeliveryEventRow {
                queue_id: r.get("queue_id"),
                rfc_message_id: r.get("rfc_message_id"),
                recipient: r.get("recipient"),
                status: parse_delivery_status(r.get::<String, _>("status").as_str()),
                smtp_reply: r.get("smtp_reply"),
                remote_host: r.get("remote_host"),
                attempt: r.get::<i64, _>("attempt").max(0) as u32,
                created_at: r.get("created_at"),
            })
            .collect(),
    };
    Ok(rows)
}

fn parse_delivery_status(raw: &str) -> DeliveryStatus {
    match raw {
        "queued" => DeliveryStatus::Queued,
        "retrying" => DeliveryStatus::Retrying,
        "delivered" => DeliveryStatus::Delivered,
        "accepted" => DeliveryStatus::Accepted,
        "bounced" => DeliveryStatus::Bounced,
        "unavailable" => DeliveryStatus::Unavailable,
        _ => DeliveryStatus::Queued,
    }
}

async fn get_signature(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<open_workspace_mail_model::api::SignatureState>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    Ok(Json(state.store.get_signature(&ws, &id).await?))
}

async fn put_signature(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<SetSignatureRequest>,
) -> Result<Json<open_workspace_mail_model::api::SignatureState>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    Ok(Json(state.store.set_signature(&ws, &id, &req).await?))
}

async fn get_vacation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<open_workspace_mail_model::api::VacationState>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    Ok(Json(state.store.get_vacation(&ws, &id).await?))
}

async fn put_vacation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<SetVacationRequest>,
) -> Result<Json<open_workspace_mail_model::api::VacationState>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    Ok(Json(state.store.set_vacation(&ws, &id, &req).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SseQuery {
    since_modseq: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SseModseqPayload {
    mailbox_id: String,
    folder_ids: Vec<String>,
    modseq: i64,
}

async fn sse_events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<SseQuery>,
) -> Result<Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>>, ApiError> {
    let ws = require_workspace(None, &headers)?;
    let mbx = state
        .store
        .get_mailbox_by_id(&ws, &id)
        .await?
        .ok_or_else(|| ApiError(MailError::new(ErrorCode::NotFound, "Mailbox not found.")))?;

    if let Some(ref bus) = state.cluster {
        bus.subscribe_mailbox(&id);
        bus.subscribe_workspace(&ws);
    }

    let rx = state.signal_tx.subscribe();
    let initial_catchup = q
        .since_modseq
        .filter(|since| mbx.modseq > *since)
        .map(|_| mbx.modseq);

    let sse_stream = stream::unfold(
        (rx, id, initial_catchup, false),
        |(mut rx, target_id, mut catchup, mut sent_hello)| async move {
            if !sent_hello {
                sent_hello = true;
                return Some((
                    Ok(Event::default().comment("connected")),
                    (rx, target_id, catchup, sent_hello),
                ));
            }
            if let Some(modseq) = catchup.take() {
                let data = serde_json::to_string(&SseModseqPayload {
                    mailbox_id: target_id.clone(),
                    folder_ids: Vec::new(),
                    modseq,
                })
                .unwrap_or_else(|_| "{}".to_string());
                return Some((
                    Ok(Event::default().event("modseq").data(data)),
                    (rx, target_id, catchup, sent_hello),
                ));
            }
            loop {
                match rx.recv().await {
                    Ok(MailboxSignal::Arrived { mailbox_id, modseq })
                        if mailbox_id == target_id =>
                    {
                        let data = serde_json::to_string(&SseModseqPayload {
                            mailbox_id,
                            folder_ids: Vec::new(),
                            modseq,
                        })
                        .unwrap_or_else(|_| "{}".to_string());
                        return Some((
                            Ok(Event::default().event("arrived").data(data)),
                            (rx, target_id, catchup, sent_hello),
                        ));
                    }
                    Ok(MailboxSignal::Modseq {
                        mailbox_id,
                        folder_ids,
                        modseq,
                    }) if mailbox_id == target_id => {
                        let data = serde_json::to_string(&SseModseqPayload {
                            mailbox_id,
                            folder_ids,
                            modseq,
                        })
                        .unwrap_or_else(|_| "{}".to_string());
                        return Some((
                            Ok(Event::default().event("modseq").data(data)),
                            (rx, target_id, catchup, sent_hello),
                        ));
                    }
                    Ok(_) => continue,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        return Some((
                            Ok(Event::default().event("modseq").data("{}")),
                            (rx, target_id, catchup, sent_hello),
                        ));
                    }
                    Err(broadcast::error::RecvError::Closed) => return None,
                }
            }
        },
    );

    // Graceful HTTP shutdown waits for every response body. Subscribers
    // may stay connected until this daemon exits, even on an idle mailbox.
    let mut shutdown = state.shutdown.clone();
    let events = sse_stream.take_until(async move {
        let _ = shutdown.wait_for(|stopping| *stopping).await;
    });
    Ok(Sse::new(events).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    ))
}
