//! Lane 4 crate: SMTP Submission (:587/:465) and IMAP4rev1 (:993) listeners with real-time
//! Open Workspace authorization callbacks, shared-mailbox read-only enforcement, and IDLE wakeups.

pub mod auth;
pub mod imap;
pub mod imap_mime;
pub mod submission;

use async_trait::async_trait;
use open_workspace_mail_model::gateway::OutboundRelayPolicy;
use open_workspace_mail_model::{bus, MailError, SendOutcome};

pub use imap::{ImapConfig, ImapServer};
pub use submission::{SubmissionConfig, SubmissionServer};

/// Required IMAP4rev1 capabilities advertised after TLS is active.
pub const IMAP_CAPABILITIES: &[&str] = &[
    "IMAP4rev1",
    "AUTH=PLAIN",
    "AUTH=OAUTHBEARER",
    "IDLE",
    "NAMESPACE",
    "SPECIAL-USE",
    "MOVE",
    "CONDSTORE",
    "UIDPLUS",
    "LITERAL+",
    "ID",
];

/// IMAP namespace prefix under which shared mailboxes are exposed.
pub const SHARED_NAMESPACE_PREFIX: &str = "Shared/";

/// Real-time signal delivered to active IMAP / Submission sessions (e.g. from local events or Valkey bus).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MailboxSignal {
    Modseq {
        mailbox_id: String,
        folder_ids: Vec<String>,
        modseq: i64,
    },
    Arrived {
        mailbox_id: String,
        modseq: i64,
    },
    AuthRevoked {
        workspace_id: Option<String>,
        event: bus::AuthRevokedEvent,
    },
}

/// Decoupled outbound submission sink implemented by Lane 6 (`OutboxWorker`) so Wave 2 crates
/// compile independently without cyclic or cross-lane dependencies.
#[async_trait]
pub trait SubmissionSink: Send + Sync {
    async fn submit_raw_submission(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        mail_from: &str,
        rcpt_to: &[String],
        raw: &[u8],
        relay_override: Option<OutboundRelayPolicy>,
    ) -> Result<SendOutcome, MailError>;
}
