use open_workspace_mail_model::api::OutboundRelayOverride;
use open_workspace_mail_model::gateway::OutboundRelayPolicy;
use open_workspace_mail_store::DkimKeySealer;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

/// SmartHost / SMTP relay configuration for outbound delivery.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmtpRelayConfig {
    pub host: String,
    pub port: u16,
    /// Transport security mode: `"tls"` / `"smtps"`, `"starttls"`, or `"none"` / `"plain"`.
    pub security: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
}

impl fmt::Debug for SmtpRelayConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SmtpRelayConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("security", &self.security)
            .field("user", &self.user)
            .field("secret", &self.secret.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

impl From<OutboundRelayOverride> for SmtpRelayConfig {
    fn from(value: OutboundRelayOverride) -> Self {
        Self {
            host: value.host,
            port: value.port,
            security: value.security,
            user: value.user,
            secret: value.secret,
        }
    }
}

impl From<&OutboundRelayOverride> for SmtpRelayConfig {
    fn from(value: &OutboundRelayOverride) -> Self {
        Self {
            host: value.host.clone(),
            port: value.port,
            security: value.security.clone(),
            user: value.user.clone(),
            secret: value.secret.clone(),
        }
    }
}

impl SmtpRelayConfig {
    /// Converts a gateway `OutboundRelayPolicy` when `enabled` is true and host is non-empty.
    pub fn from_policy(policy: &OutboundRelayPolicy) -> Option<Self> {
        if !policy.enabled || policy.host.trim().is_empty() {
            return None;
        }
        Some(Self {
            host: policy.host.trim().to_string(),
            port: policy.port,
            security: policy.security.clone(),
            user: policy.user.clone(),
            secret: policy.secret.clone(),
        })
    }
}

/// Configuration for [`crate::OutboxWorker`].
#[derive(Clone)]
pub struct OutboxWorkerConfig {
    pub worker_id: String,
    pub poll_interval: Duration,
    pub lease_duration: Duration,
    pub max_concurrent: usize,
    pub ehlo_domain: String,
    pub relay: Option<SmtpRelayConfig>,
    pub test_peer_addr: Option<SocketAddr>,
    /// Test-only per-domain MX failover target list `(exchange, addr)` (active only when `allow_loopback_in_test` is true).
    pub test_mx_routes: Option<HashMap<String, Vec<(String, SocketAddr)>>>,
    pub allow_loopback_in_test: bool,
    pub test_mode: bool,
    pub sealer: Option<Arc<DkimKeySealer>>,
}

impl fmt::Debug for OutboxWorkerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OutboxWorkerConfig")
            .field("worker_id", &self.worker_id)
            .field("poll_interval", &self.poll_interval)
            .field("lease_duration", &self.lease_duration)
            .field("max_concurrent", &self.max_concurrent)
            .field("ehlo_domain", &self.ehlo_domain)
            .field("relay", &self.relay)
            .field("test_peer_addr", &self.test_peer_addr)
            .field("allow_loopback_in_test", &self.allow_loopback_in_test)
            .field("test_mode", &self.test_mode)
            .field("sealer", &self.sealer)
            .finish()
    }
}

impl Default for OutboxWorkerConfig {
    fn default() -> Self {
        Self {
            worker_id: format!("outbox-{}", uuid::Uuid::new_v4()),
            poll_interval: Duration::from_secs(2),
            lease_duration: Duration::from_millis(crate::OUTBOX_LEASE_MS as u64),
            max_concurrent: 16,
            ehlo_domain: "localhost".to_string(),
            relay: None,
            test_peer_addr: None,
            test_mx_routes: None,
            allow_loopback_in_test: false,
            test_mode: false,
            sealer: None,
        }
    }
}
