//! Internal HTTP `/internal/v1/*` API DTOs for `open-workspace-mail` (decision 0105).

use crate::{
    EmailAddress, FolderRole, MailAttachmentRef, MailboxKind, MailboxStatus, OutboxState,
    ReportedDelivery,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainProvisionRequest {
    pub workspace_id: String,
    pub domain: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dkim_selector: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dkim_alg: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainProvisionResponse {
    pub domain: String,
    pub verified: bool,
    pub dkim_selector: String,
    pub dkim_alg: String,
    pub dkim_public_key: String,
    pub dkim_dns_name: String,
    pub dkim_dns_value: String,
    pub outbound_mode: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DkimRecordItem {
    pub selector: String,
    pub alg: String,
    pub public_key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DkimRotateRequest {
    #[serde(default)]
    pub promote: Option<bool>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub alg: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DkimRotateResponse {
    pub domain: String,
    pub dkim_selector: String,
    pub dkim_alg: String,
    pub dkim_public_key: String,
    pub dkim_dns_name: String,
    pub dkim_dns_value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dkim_next_selector: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dkim_next_public_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dkim_next_dns_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dkim_next_dns_value: Option<String>,
    pub promoted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainRecord {
    pub id: String,
    pub workspace_id: String,
    pub domain: String,
    pub verified: bool,
    pub dkim_selector: String,
    pub dkim_alg: String,
    pub dkim_public_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dkim_next_selector: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dkim_next_public_key: Option<String>,
    pub outbound_mode: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMailboxRequest {
    pub workspace_id: String,
    #[serde(default)]
    pub domain_id: Option<String>,
    pub address: String,
    pub kind: MailboxKind,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub quota_bytes: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxRecord {
    pub id: String,
    pub workspace_id: String,
    pub domain_id: String,
    pub address: String,
    pub kind: MailboxKind,
    pub status: MailboxStatus,
    pub display_name: String,
    pub text_signature: String,
    pub version: i64,
    pub modseq: i64,
    pub quota_bytes: i64,
    pub used_bytes: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchMailboxRequest {
    #[serde(default)]
    pub status: Option<MailboxStatus>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub text_signature: Option<String>,
    #[serde(default)]
    pub quota_bytes: Option<i64>,
    #[serde(default)]
    pub version: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetAliasRequest {
    pub alias: String,
    pub present: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetainedAccessResponse {
    pub mailbox_id: String,
    pub address: String,
    pub status: MailboxStatus,
    pub readable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderRecord {
    pub id: String,
    pub workspace_id: String,
    pub mailbox_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<FolderRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub uid_validity: i64,
    pub next_uid: i64,
    pub total_count: i64,
    pub unread_count: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFolderRequest {
    pub name: String,
    #[serde(default)]
    pub role: Option<FolderRole>,
    #[serde(default)]
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameFolderRequest {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDetail {
    pub id: String,
    pub thread_id: String,
    pub message_id: String,
    pub mailbox_id: String,
    pub folder_ids: Vec<String>,
    pub labels: Vec<String>,
    pub from: Vec<EmailAddress>,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub reply_to: Vec<EmailAddress>,
    pub in_reply_to: Vec<String>,
    pub references: Vec<String>,
    pub subject: String,
    pub preview: String,
    pub body_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_html: Option<String>,
    pub received_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_offset: Option<String>,
    #[serde(default)]
    pub languages: Vec<String>,
    pub has_attachment: bool,
    pub attachments: Vec<MailAttachmentRef>,
    pub is_seen: bool,
    pub is_flagged: bool,
    pub is_draft: bool,
    pub is_answered: bool,
    pub ai_generated: bool,
    pub raw_size: u64,
    pub modseq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadResponse {
    pub thread_id: String,
    pub subject: String,
    pub messages: Vec<MessageDetail>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkRequest {
    pub message_ids: Vec<String>,
    pub seen: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StarRequest {
    pub message_ids: Vec<String>,
    pub flagged: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelRequest {
    pub message_ids: Vec<String>,
    #[serde(default)]
    pub add: Vec<String>,
    #[serde(default)]
    pub remove: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveRequest {
    pub message_ids: Vec<String>,
    #[serde(default)]
    pub to_folder_id: Option<String>,
    #[serde(default)]
    pub to_role: Option<FolderRole>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobUploadResponse {
    pub blob_id: String,
    pub sha256: String,
    pub size: u64,
    pub content_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftSaveResponse {
    pub draft_id: String,
    pub message_id: String,
    pub saved_at: i64,
    #[serde(default)]
    pub attachments: Vec<MailAttachmentRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureState {
    pub state: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSignatureRequest {
    #[serde(default)]
    pub expected_state: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VacationState {
    pub enabled: bool,
    pub subject: String,
    pub text_body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_at: Option<i64>,
    pub version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetVacationRequest {
    pub enabled: bool,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub text_body: String,
    #[serde(default)]
    pub start_at: Option<i64>,
    #[serde(default)]
    pub end_at: Option<i64>,
    #[serde(default)]
    pub expected_version: Option<i64>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundRelayOverride {
    pub host: String,
    pub port: u16,
    pub security: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
}

impl fmt::Debug for OutboundRelayOverride {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OutboundRelayOverride")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("security", &self.security)
            .field("user", &self.user)
            .field("secret", &self.secret.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarInvitePayload {
    pub method: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnSendRequest {
    pub send_id: String,
    pub workspace_id: String,
    pub from: EmailAddress,
    pub to: String,
    pub subject: String,
    pub text: String,
    #[serde(default)]
    pub html: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub auto_submitted: Option<String>,
    #[serde(default)]
    pub calendar: Option<CalendarInvitePayload>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub relay: Option<OutboundRelayOverride>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverySearchQuery {
    pub workspace_id: String,
    #[serde(default)]
    pub sender: Option<String>,
    #[serde(default)]
    pub recipient: Option<String>,
    #[serde(default)]
    pub message_id: Option<String>,
    #[serde(default)]
    pub send_id: Option<String>,
    #[serde(default)]
    pub after: Option<i64>,
    #[serde(default)]
    pub before: Option<i64>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverySearchItem {
    pub send_id: String,
    pub queue_id: String,
    pub message_id: String,
    pub sender: String,
    pub recipients: Vec<ReportedDelivery>,
    pub state: OutboxState,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverySearchResponse {
    pub items: Vec<DeliverySearchItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundReceiveRequest {
    pub workspace_id: String,
    pub address: String,
    #[serde(default)]
    pub raw_base64: Option<String>,
    #[serde(default)]
    pub raw_blob_id: Option<String>,
    #[serde(default)]
    pub sender_ip: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundReceiveResponse {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAppendRequest {
    #[serde(default)]
    pub folder_role: Option<FolderRole>,
    #[serde(default)]
    pub folder_name: Option<String>,
    pub raw_bytes_base64: String,
    #[serde(default)]
    pub flags: Vec<String>,
    #[serde(default)]
    pub internal_date_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAppendResponse {
    pub message_id: String,
    pub folder_id: String,
    pub imap_uid: i64,
    pub duplicate: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedWelcomeRequest {
    pub id: String,
    pub address: String,
    pub subject: String,
    pub text: String,
    pub language: String,
    #[serde(default)]
    pub retry: Option<bool>,
    pub from: EmailAddress,
}
