//! Lane 1 crate: tiered full-text search backends (SQLite FTS5, PostgreSQL GIN, optional Tantivy)
//! satisfying MAIL-027 and MAIL-096 (< 2s over 100,000 messages; decision 0105).

pub mod db_backend;
#[cfg(feature = "tantivy-search")]
pub mod tantivy_backend;

#[cfg(test)]
mod tests;

use async_trait::async_trait;
use open_workspace_mail_model::{MailError, MailPage, MailSearchQuery};

pub use db_backend::{build_fts5_match_expr, escape_fts5_tokens, DbSearchBackend};
#[cfg(feature = "tantivy-search")]
pub use tantivy_backend::TantivySearchBackend;

pub(crate) fn truncate_preview(text: &str, max_chars: usize) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchBackendKind {
    SqliteFts5,
    PostgresGin,
    Tantivy,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchIndexDoc {
    pub message_id: String,
    pub workspace_id: String,
    pub mailbox_id: String,
    pub thread_id: String,
    pub rfc_message_id: String,
    pub folder_ids: Vec<String>,
    pub labels: Vec<String>,
    pub subject: String,
    pub body_text: String,
    pub from: String,
    pub to: Vec<String>,
    pub preview: String,
    pub received_at: i64,
    pub sent_at: Option<i64>,
    pub sent_offset: Option<String>,
    pub has_attachment: bool,
    pub is_seen: bool,
    pub is_flagged: bool,
}

#[async_trait]
pub trait SearchBackend: Send + Sync {
    fn kind(&self) -> SearchBackendKind;

    async fn search(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        query: &MailSearchQuery,
    ) -> Result<MailPage, MailError>;

    async fn index_message(&self, doc: &SearchIndexDoc) -> Result<(), MailError>;

    async fn delete_message(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        message_id: &str,
    ) -> Result<(), MailError>;

    async fn rebuild_mailbox(&self, workspace_id: &str, mailbox_id: &str)
        -> Result<u64, MailError>;
}
