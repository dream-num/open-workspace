//! Internal mail gateway callback DTOs and client trait (`/internal/mail-gateway/v1/*`).

use crate::{
    EmailAddress, FolderRole, GatewayAuthRequest, GatewayAuthResponse, GatewayRouteRequest,
    GatewayRouteResponse, MailError,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayRoutePolicy {
    #[serde(default)]
    pub spam_filter_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spam_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spam_action: Option<String>,
    #[serde(default)]
    pub virus_scan_enabled: bool,
    #[serde(default)]
    pub block_executable_attachments: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_inbound_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_outbound_attachment_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legal_signature: Option<String>,
    #[serde(default)]
    pub blocked_senders: Vec<String>,
    #[serde(default)]
    pub org_rules: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayRouteEnvelope {
    #[serde(flatten)]
    pub route: GatewayRouteResponse,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<GatewayRoutePolicy>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundRelayPolicy {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub security: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
}

impl fmt::Debug for OutboundRelayPolicy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OutboundRelayPolicy")
            .field("enabled", &self.enabled)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("security", &self.security)
            .field("user", &self.user)
            .field("secret", &self.secret.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayAuthEnvelope {
    #[serde(flatten)]
    pub auth: GatewayAuthResponse,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outbound_policy: Option<OutboundRelayPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_policy: Option<GatewayRoutePolicy>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventsArrivedRequest {
    pub workspace_id: String,
    pub mailbox_id: String,
    pub address: String,
    pub message_id: String,
    pub rfc_message_id: String,
    pub folder_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_role: Option<FolderRole>,
    pub from: EmailAddress,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub return_path: Option<String>,
    pub subject: String,
    pub received_at: i64,
    pub is_seen: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_submitted: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precedence: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub list_unsubscribe: Option<String>,
}

/// The authenticated control plane checks references after DATA and before storing a message.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageCheck {
    pub workspace: String,
    pub address: String,
    pub sender: String,
    pub author: String,
    pub message_id: String,
    pub in_reply_to: Vec<String>,
    pub subject: String,
    pub text: String,
    pub inbox: bool,
    pub authentication_failed: bool,
    pub verified_sender: bool,
    pub submitted: bool,
    pub message_digest: Option<String>,
    pub list_reply_to: Option<String>,
    pub discussion: Option<ReplyDiscussion>,
    pub direct_recipients: Vec<String>,
    pub visible: Vec<String>,
    pub submitting_user: Option<String>,
    pub recipients: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyDiscussion {
    pub group_id: String,
    pub topic_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDecision {
    pub discussion: Option<ReplyDiscussion>,
    pub allowed: bool,
    pub members: Option<Vec<String>>,
    pub reply_to: Option<String>,
}

#[async_trait]
pub trait GatewayClient: Send + Sync {
    async fn check_message(&self, _request: &MessageCheck) -> Result<MessageDecision, MailError> {
        Ok(MessageDecision {
            discussion: None,
            allowed: true,
            members: None,
            reply_to: None,
        })
    }
    async fn route(&self, req: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError>;
    async fn auth(&self, req: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError>;
    async fn events_arrived(&self, event: &EventsArrivedRequest) -> Result<(), MailError>;
}
