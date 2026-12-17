//! Frozen domain models, error codes, internal HTTP API contracts, and Valkey bus payloads
//! for `open-workspace-mail` (decision 0105).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub mod api;
pub mod events;
pub mod gateway;

/// Schema migration ID required in `schema_migrations` before `open-workspace-mail` starts.
pub const REQUIRED_MIGRATION_ID: i64 = 845;

/// Content-addressed blob namespace prefix isolated from Drive blobs.
pub const MAIL_BLOB_PREFIX: &str = "mail/v1/sha256";

/// Builds a canonical content-addressed blob key from a lowercase hex SHA-256 digest.
pub fn blob_key_for_sha256(sha256_hex: &str, compressed: bool) -> String {
    let ext = if compressed { "zst" } else { "raw" };
    let h1 = sha256_hex.get(0..2).unwrap_or("00");
    let h2 = sha256_hex.get(2..4).unwrap_or("00");
    format!("{MAIL_BLOB_PREFIX}/{h1}/{h2}/{sha256_hex}.{ext}")
}

/// Wire error codes aligned 1:1 with `@open-workspace/core/errors` (`WorkspaceError`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidInput,
    Unauthenticated,
    Forbidden,
    NotFound,
    Conflict,
    PreconditionFailed,
    Unsupported,
    NotEnabled,
    NotConfigured,
    Unavailable,
    RateLimited,
    Internal,
}

impl ErrorCode {
    pub const fn http_status(self) -> u16 {
        match self {
            Self::InvalidInput => 400,
            Self::Unauthenticated => 401,
            Self::Forbidden => 403,
            Self::NotFound => 404,
            Self::Conflict => 409,
            Self::PreconditionFailed => 412,
            Self::Unsupported => 501,
            Self::NotEnabled => 403,
            Self::NotConfigured => 412,
            Self::Unavailable => 503,
            Self::RateLimited => 429,
            Self::Internal => 500,
        }
    }
}

/// Wire error envelope returned by `open-workspace-mail` internal endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBody {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<serde_json::Value>,
}

#[derive(Debug, thiserror::Error)]
#[error("{code:?}: {message}")]
pub struct MailError {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: Option<bool>,
    pub retry_after: Option<u64>,
}

impl MailError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retryable: None,
            retry_after: None,
        }
    }

    pub fn to_body(&self) -> ErrorBody {
        ErrorBody {
            code: self.code,
            message: self.message.clone(),
            retryable: self.retryable,
            retry_after: self.retry_after,
            detail: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MailboxKind {
    Personal,
    Shared,
    OrgSender,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MailboxStatus {
    Active,
    Retained,
    Disabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderRole {
    Inbox,
    Sent,
    Drafts,
    Archive,
    Spam,
    Trash,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MailMove {
    Inbox,
    Archive,
    Spam,
    Trash,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStatus {
    Queued,
    Retrying,
    Delivered,
    Accepted,
    Bounced,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboxState {
    Queued,
    Sending,
    Retrying,
    Accepted,
    Bounced,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmailAddress {
    pub email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSentDate {
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAttachmentRef {
    pub blob_id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub content_type: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inline: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSummary {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub from: String,
    pub to: Vec<String>,
    pub subject: String,
    pub received_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent: Option<MailSentDate>,
    pub preview: String,
    pub unread: bool,
    pub starred: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub has_attachment: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSearchQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_attachment: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub limit: u32,
    #[serde(default)]
    pub position: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailPage {
    pub messages: Vec<MailSummary>,
    pub total: u64,
    pub position: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingDraft {
    pub message_id: String,
    pub from: String,
    pub to: Vec<String>,
    #[serde(default)]
    pub cc: Vec<String>,
    #[serde(default)]
    pub bcc: Vec<String>,
    pub subject: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    #[serde(default)]
    pub references: Vec<String>,
    #[serde(default)]
    pub attachments: Vec<MailAttachmentRef>,
    #[serde(default)]
    pub ai_generated: bool,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRequest {
    #[serde(default)]
    pub visible_to: Option<Vec<String>>,
    #[serde(default)]
    pub visible_cc: Option<Vec<String>>,
    #[serde(default)]
    pub reply_to: Vec<String>,
    pub send: String,
    pub message_id: String,
    pub from: String,
    pub to: Vec<String>,
    #[serde(default)]
    pub cc: Vec<String>,
    #[serde(default)]
    pub bcc: Vec<String>,
    pub subject: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    #[serde(default)]
    pub references: Vec<String>,
    #[serde(default)]
    pub attachments: Vec<MailAttachmentRef>,
    #[serde(default)]
    pub ai_generated: bool,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub retry: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecipientOutcome {
    pub address: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<DeliveryStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendOutcome {
    pub send: String,
    pub message_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submission: Option<String>,
    pub state: String,
    pub recipients: Vec<RecipientOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub found: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedDelivery {
    pub recipient: String,
    pub status: DeliveryStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tries: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

/// Health response for `GET /internal/v1/healthz`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub mode: String,
    pub db: String,
    pub storage: String,
    pub bus: String,
    pub schema_version: i64,
}

/// Callback request: `POST /internal/mail-gateway/v1/route` (inbound SMTP RCPT TO).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayRouteRequest {
    pub address: String,
    pub sender_ip: String,
    pub mail_from: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayRouteResponse {
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub smtp_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mailbox_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<MailboxKind>,
}

/// Callback request: `POST /internal/mail-gateway/v1/auth` (IMAP / SMTP Submission).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayAuthRequest {
    pub protocol: String,
    pub username: String,
    pub credential_type: String,
    pub secret: String,
    pub client_ip: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedMailbox {
    pub mailbox_id: String,
    pub address: String,
    pub kind: MailboxKind,
    pub can_read: bool,
    pub can_send_as: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayAuthResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default)]
    pub mailboxes: Vec<AuthorizedMailbox>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Valkey channel naming aligned with `platform/server-core/src/bus/redis.ts` (`workspace.<domain>:{tag}`).
pub mod bus {
    use serde::{Deserialize, Serialize};

    pub const CLIENT_NAME: &str = "open-workspace-mail";

    pub fn arrived_channel(namespace: &str, workspace_id: &str) -> String {
        format!("{namespace}workspace.mail.arrived:{{{workspace_id}}}")
    }

    pub fn modseq_channel(namespace: &str, mailbox_id: &str) -> String {
        format!("{namespace}workspace.mail.modseq:{{{mailbox_id}}}")
    }

    pub fn queue_wake_channel(namespace: &str) -> String {
        format!("{namespace}workspace.mail.queue:wake")
    }

    pub fn auth_revoked_channel(namespace: &str, workspace_id: &str) -> String {
        format!("{namespace}workspace.mail.auth.revoked:{{{workspace_id}}}")
    }

    pub fn mx_rate_key(namespace: &str, rcpt_domain: &str) -> String {
        format!("{namespace}workspace.mail.rate.mx:{{{rcpt_domain}}}")
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ArrivedEvent {
        pub mailbox_id: String,
        pub address: String,
        pub message_id: String,
        pub received_at: i64,
        pub modseq: i64,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ModseqEvent {
        pub folder_ids: Vec<String>,
        pub modseq: i64,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct QueueWakeEvent {
        pub workspace_id: String,
        pub queue_id: String,
        pub rcpt_domain: String,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct AuthRevokedEvent {
        #[serde(skip_serializing_if = "Option::is_none")]
        pub user_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub mailbox_id: Option<String>,
        pub reason: String,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_serialize_matching_workspace_error() {
        let body = MailError::new(ErrorCode::PreconditionFailed, "domain missing").to_body();
        let json = serde_json::to_string(&body).expect("serialize error body");
        assert!(json.contains("\"code\":\"precondition_failed\""));
        assert_eq!(ErrorCode::PreconditionFailed.http_status(), 412);
    }

    #[test]
    fn blob_key_uses_isolated_mail_prefix() {
        let key = blob_key_for_sha256("abcdef123456", true);
        assert_eq!(key, "mail/v1/sha256/ab/cd/abcdef123456.zst");
        assert_eq!(
            blob_key_for_sha256("abcdef123456", false),
            "mail/v1/sha256/ab/cd/abcdef123456.raw"
        );
    }

    #[test]
    fn valkey_channels_use_workspace_namespace_and_hash_tags() {
        assert_eq!(
            bus::arrived_channel("", "org-1"),
            "workspace.mail.arrived:{org-1}"
        );
        assert_eq!(
            bus::modseq_channel("test:", "mbx-9"),
            "test:workspace.mail.modseq:{mbx-9}"
        );
        assert_eq!(
            bus::mx_rate_key("", "gmail.com"),
            "workspace.mail.rate.mx:{gmail.com}"
        );
    }
}
