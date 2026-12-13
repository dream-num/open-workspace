//! SQLite FTS5 (`mail_messages_fts`) and PostgreSQL GIN (`mail_messages_search_idx`)
//! search backend implementation.

use crate::{truncate_preview, SearchBackend, SearchBackendKind, SearchIndexDoc};
use async_trait::async_trait;
use open_workspace_mail_model::{
    EmailAddress, ErrorCode, FolderRole, MailAttachmentRef, MailError, MailPage, MailSearchQuery,
    MailSentDate, MailSummary,
};
use open_workspace_mail_store::{DbPool, MailStore};
use sqlx::{Postgres, QueryBuilder, Row, Sqlite};
use std::collections::HashSet;
use std::sync::Arc;

pub struct DbSearchBackend {
    store: Arc<MailStore>,
}

impl DbSearchBackend {
    pub fn new(store: Arc<MailStore>) -> Self {
        Self { store }
    }

    async fn search_drafts_and_folder_messages(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        query: &MailSearchQuery,
        required_folder_id: Option<&str>,
        exclude_ids: &[String],
        label_ids: &HashSet<String>,
    ) -> Result<MailPage, MailError> {
        let limit = query.limit.clamp(1, 500) as i64;
        let offset = query.position as i64;
        let fetch_limit = offset.saturating_add(limit);

        let mut combined: Vec<MailSummary> = Vec::new();
        let drafts_total: i64;

        match self.store.db() {
            DbPool::Sqlite(pool) => {
                let build_draft_where = |qb: &mut QueryBuilder<'_, Sqlite>| {
                    qb.push(" WHERE d.workspace_id = ")
                        .push_bind(workspace_id.to_string())
                        .push(" AND d.mailbox_id = ")
                        .push_bind(mailbox_id.to_string());
                    if let Some(ref from) = query.from {
                        for piece in from.split_whitespace() {
                            if !piece.is_empty() {
                                qb.push(" AND LOWER(d.from_address) LIKE LOWER(")
                                    .push_bind(escape_like(piece))
                                    .push(") ESCAPE '\\'");
                            }
                        }
                    }
                    if let Some(ref to) = query.to {
                        for piece in to.split_whitespace() {
                            if !piece.is_empty() {
                                qb.push(" AND LOWER(d.to_json) LIKE LOWER(")
                                    .push_bind(escape_like(piece))
                                    .push(") ESCAPE '\\'");
                            }
                        }
                    }
                    if let Some(ref subj) = query.subject {
                        for tok in escape_fts5_tokens(subj) {
                            let bare = tok.trim_matches('"');
                            qb.push(" AND LOWER(d.subject) LIKE LOWER(")
                                .push_bind(escape_like(bare))
                                .push(") ESCAPE '\\'");
                        }
                    }
                    if let Some(ref body) = query.body {
                        for tok in escape_fts5_tokens(body) {
                            let bare = tok.trim_matches('"');
                            qb.push(" AND LOWER(d.body_text) LIKE LOWER(")
                                .push_bind(escape_like(bare))
                                .push(") ESCAPE '\\'");
                        }
                    }
                    if let Some(ref txt) = query.text {
                        for tok in escape_fts5_tokens(txt) {
                            let bare = tok.trim_matches('"');
                            let pat = escape_like(bare);
                            qb.push(" AND (LOWER(d.subject) LIKE LOWER(")
                                .push_bind(pat.clone())
                                .push(") ESCAPE '\\' OR LOWER(d.body_text) LIKE LOWER(")
                                .push_bind(pat.clone())
                                .push(") ESCAPE '\\' OR LOWER(d.from_address) LIKE LOWER(")
                                .push_bind(pat.clone())
                                .push(") ESCAPE '\\' OR LOWER(d.to_json) LIKE LOWER(")
                                .push_bind(pat)
                                .push(") ESCAPE '\\')");
                        }
                    }
                    if let Some(after) = query.after {
                        qb.push(" AND d.saved_at >= ").push_bind(after);
                    }
                    if let Some(before) = query.before {
                        qb.push(" AND d.saved_at < ").push_bind(before);
                    }
                    if let Some(has_att) = query.has_attachment {
                        if has_att {
                            qb.push(" AND d.attachments_json <> '[]'");
                        } else {
                            qb.push(" AND d.attachments_json = '[]'");
                        }
                    }
                };

                let mut count_qb =
                    QueryBuilder::<Sqlite>::new("SELECT COUNT(*) FROM mail_drafts d");
                build_draft_where(&mut count_qb);
                drafts_total = count_qb
                    .build_query_scalar()
                    .fetch_one(pool)
                    .await
                    .map_err(db_err)?;

                let mut select_qb = QueryBuilder::<Sqlite>::new(
                    "SELECT d.id, d.rfc_message_id, d.from_address, d.to_json, d.subject, d.body_text, d.attachments_json, d.saved_at FROM mail_drafts d",
                );
                build_draft_where(&mut select_qb);
                select_qb
                    .push(" ORDER BY d.saved_at DESC, d.id DESC LIMIT ")
                    .push_bind(fetch_limit);

                let rows = select_qb.build().fetch_all(pool).await.map_err(db_err)?;
                for row in rows {
                    combined.push(decode_draft_summary_sqlite(&row));
                }
            }
            DbPool::Postgres(pool) => {
                let build_draft_where = |qb: &mut QueryBuilder<'_, Postgres>| {
                    qb.push(" WHERE d.workspace_id = ")
                        .push_bind(workspace_id.to_string())
                        .push(" AND d.mailbox_id = ")
                        .push_bind(mailbox_id.to_string());
                    if let Some(ref from) = query.from {
                        for piece in from.split_whitespace() {
                            if !piece.is_empty() {
                                qb.push(" AND d.from_address ILIKE ")
                                    .push_bind(escape_like(piece))
                                    .push(" ESCAPE '\\'");
                            }
                        }
                    }
                    if let Some(ref to) = query.to {
                        for piece in to.split_whitespace() {
                            if !piece.is_empty() {
                                qb.push(" AND d.to_json ILIKE ")
                                    .push_bind(escape_like(piece))
                                    .push(" ESCAPE '\\'");
                            }
                        }
                    }
                    if let Some(ref subj) = query.subject {
                        for tok in escape_fts5_tokens(subj) {
                            let bare = tok.trim_matches('"');
                            qb.push(" AND d.subject ILIKE ")
                                .push_bind(escape_like(bare))
                                .push(" ESCAPE '\\'");
                        }
                    }
                    if let Some(ref body) = query.body {
                        for tok in escape_fts5_tokens(body) {
                            let bare = tok.trim_matches('"');
                            qb.push(" AND d.body_text ILIKE ")
                                .push_bind(escape_like(bare))
                                .push(" ESCAPE '\\'");
                        }
                    }
                    if let Some(ref txt) = query.text {
                        for tok in escape_fts5_tokens(txt) {
                            let bare = tok.trim_matches('"');
                            let pat = escape_like(bare);
                            qb.push(" AND (d.subject ILIKE ")
                                .push_bind(pat.clone())
                                .push(" ESCAPE '\\' OR d.body_text ILIKE ")
                                .push_bind(pat.clone())
                                .push(" ESCAPE '\\' OR d.from_address ILIKE ")
                                .push_bind(pat.clone())
                                .push(" ESCAPE '\\' OR d.to_json ILIKE ")
                                .push_bind(pat)
                                .push(" ESCAPE '\\')");
                        }
                    }
                    if let Some(after) = query.after {
                        qb.push(" AND d.saved_at >= ").push_bind(after);
                    }
                    if let Some(before) = query.before {
                        qb.push(" AND d.saved_at < ").push_bind(before);
                    }
                    if let Some(has_att) = query.has_attachment {
                        if has_att {
                            qb.push(" AND d.attachments_json <> '[]'");
                        } else {
                            qb.push(" AND d.attachments_json = '[]'");
                        }
                    }
                };

                let mut count_qb =
                    QueryBuilder::<Postgres>::new("SELECT COUNT(*)::BIGINT FROM mail_drafts d");
                build_draft_where(&mut count_qb);
                drafts_total = count_qb
                    .build_query_scalar()
                    .fetch_one(pool)
                    .await
                    .map_err(db_err)?;

                let mut select_qb = QueryBuilder::<Postgres>::new(
                    "SELECT d.id, d.rfc_message_id, d.from_address, d.to_json, d.subject, d.body_text, d.attachments_json, d.saved_at FROM mail_drafts d",
                );
                build_draft_where(&mut select_qb);
                select_qb
                    .push(" ORDER BY d.saved_at DESC, d.id DESC LIMIT ")
                    .push_bind(fetch_limit);

                let rows = select_qb.build().fetch_all(pool).await.map_err(db_err)?;
                for row in rows {
                    combined.push(decode_draft_summary_pg(&row));
                }
            }
        }

        // Merge with any `mail_messages` stored directly in the Drafts folder (e.g. IMAP APPEND \Draft).
        let mut msg_query = query.clone();
        msg_query.position = 0;
        msg_query.limit = fetch_limit.min(500) as u32;
        let msg_page = self
            .search_messages_only(
                workspace_id,
                mailbox_id,
                &msg_query,
                required_folder_id,
                exclude_ids,
                label_ids,
            )
            .await?;

        let total = drafts_total.max(0) as u64 + msg_page.total;
        combined.extend(msg_page.messages);
        combined.sort_by(|a, b| {
            b.received_at
                .cmp(&a.received_at)
                .then_with(|| b.id.cmp(&a.id))
        });

        let start = (offset as usize).min(combined.len());
        let end = (start + limit as usize).min(combined.len());
        Ok(MailPage {
            messages: combined[start..end].to_vec(),
            total,
            position: query.position,
        })
    }

    async fn search_messages_only(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        query: &MailSearchQuery,
        required_folder_id: Option<&str>,
        exclude_ids: &[String],
        label_ids: &HashSet<String>,
    ) -> Result<MailPage, MailError> {
        let limit = query.limit.clamp(1, 500) as i64;
        let offset = query.position as i64;

        match self.store.db() {
            DbPool::Sqlite(pool) => {
                let fts_match = build_fts5_match_expr(query);
                let build_from_where = |qb: &mut QueryBuilder<'_, Sqlite>| {
                    if fts_match.is_some() {
                        // Keep FTS5 as the outer loop for both count and page. Otherwise
                        // SQLite can probe MATCH once per row in a mailbox index.
                        qb.push(" FROM mail_messages_fts fts CROSS JOIN mail_messages m ON m.rowid = fts.rowid");
                    } else {
                        qb.push(" FROM mail_messages m");
                    }
                    qb.push(" WHERE m.workspace_id = ")
                        .push_bind(workspace_id.to_string())
                        .push(" AND m.mailbox_id = ")
                        .push_bind(mailbox_id.to_string());

                    if let Some(ref fts) = fts_match {
                        qb.push(" AND mail_messages_fts MATCH ")
                            .push_bind(fts.clone());
                    }
                    if let Some(fid) = required_folder_id {
                        qb.push(" AND EXISTS (SELECT 1 FROM mail_message_folders mf WHERE mf.message_id = m.id AND mf.folder_id = ")
                            .push_bind(fid.to_string())
                            .push(")");
                    }
                    if !exclude_ids.is_empty() {
                        qb.push(" AND NOT EXISTS (SELECT 1 FROM mail_message_folders mf WHERE mf.message_id = m.id AND mf.folder_id IN (");
                        for (i, ex) in exclude_ids.iter().enumerate() {
                            if i > 0 {
                                qb.push(", ");
                            }
                            qb.push_bind(ex.clone());
                        }
                        qb.push("))");
                    }
                    if let Some(after) = query.after {
                        qb.push(" AND m.received_at >= ").push_bind(after);
                    }
                    if let Some(before) = query.before {
                        qb.push(" AND m.received_at < ").push_bind(before);
                    }
                    if let Some(has_att) = query.has_attachment {
                        qb.push(" AND m.has_attachment = ").push_bind(if has_att {
                            1i64
                        } else {
                            0i64
                        });
                    }
                };

                let mut count_qb = QueryBuilder::<Sqlite>::new("SELECT COUNT(*)");
                build_from_where(&mut count_qb);
                let total: i64 = count_qb
                    .build_query_scalar()
                    .fetch_one(pool)
                    .await
                    .map_err(db_err)?;

                let mut select_qb = QueryBuilder::<Sqlite>::new(
                    "SELECT m.id, m.rfc_message_id, m.from_json, m.to_json, m.subject, m.received_at, m.sent_at, m.sent_offset, m.preview, m.is_seen, m.is_flagged, m.thread_id, m.has_attachment",
                );
                build_from_where(&mut select_qb);
                select_qb
                    .push(" ORDER BY m.received_at DESC, m.id DESC LIMIT ")
                    .push_bind(limit)
                    .push(" OFFSET ")
                    .push_bind(offset);

                let rows = select_qb.build().fetch_all(pool).await.map_err(db_err)?;
                let mut messages = Vec::with_capacity(rows.len());
                for row in rows {
                    let msg_id: String = row.get("id");
                    let labels = fetch_labels_sqlite(pool, &msg_id, label_ids).await?;
                    let from_list: Vec<EmailAddress> =
                        serde_json::from_str(row.get("from_json")).unwrap_or_default();
                    let to_list: Vec<EmailAddress> =
                        serde_json::from_str(row.get("to_json")).unwrap_or_default();
                    let sent_at: Option<i64> = row.get("sent_at");
                    let sent_offset: Option<String> = row.get("sent_offset");
                    let preview_raw: String = row.get("preview");
                    messages.push(MailSummary {
                        id: msg_id,
                        message_id: Some(row.get("rfc_message_id")),
                        from: from_list
                            .into_iter()
                            .next()
                            .map(|a| a.email)
                            .unwrap_or_default(),
                        to: to_list.into_iter().map(|a| a.email).collect(),
                        subject: row.get("subject"),
                        received_at: row.get("received_at"),
                        sent: sent_at.map(|at| MailSentDate {
                            at,
                            offset: sent_offset,
                        }),
                        preview: truncate_preview(&preview_raw, 240),
                        unread: row.get::<i64, _>("is_seen") == 0,
                        starred: row.get::<i64, _>("is_flagged") != 0,
                        thread_id: Some(row.get("thread_id")),
                        has_attachment: row.get::<i64, _>("has_attachment") != 0,
                        labels,
                    });
                }

                Ok(MailPage {
                    messages,
                    total: total.max(0) as u64,
                    position: query.position,
                })
            }
            DbPool::Postgres(pool) => {
                let mut gin_parts = Vec::new();
                for val in [&query.text, &query.subject, &query.body]
                    .into_iter()
                    .flatten()
                {
                    let t = val.trim();
                    if !t.is_empty() && t.chars().any(char::is_alphanumeric) {
                        gin_parts.push(t.to_string());
                    }
                }
                for val in [&query.from, &query.to].into_iter().flatten() {
                    let t = val.trim();
                    if t.contains('@') && t.chars().any(char::is_alphanumeric) {
                        gin_parts.push(t.to_string());
                    }
                }
                let gin_query = if gin_parts.is_empty() {
                    None
                } else {
                    Some(gin_parts.join(" "))
                };

                let build_where = |qb: &mut QueryBuilder<'_, Postgres>| {
                    qb.push(" WHERE m.workspace_id = ")
                        .push_bind(workspace_id.to_string())
                        .push(" AND m.mailbox_id = ")
                        .push_bind(mailbox_id.to_string());

                    if let Some(ref gq) = gin_query {
                        qb.push(
                            " AND to_tsvector('simple', coalesce(m.subject, '') || ' ' || coalesce(m.body_text, '') || ' ' || coalesce(m.from_json, '') || ' ' || coalesce(m.to_json, '')) @@ plainto_tsquery('simple', ",
                        )
                        .push_bind(gq.clone())
                        .push(")");
                    }
                    if let Some(ref subj) = query.subject {
                        let t = subj.trim();
                        if !t.is_empty() && t.chars().any(char::is_alphanumeric) {
                            qb.push(" AND to_tsvector('simple', coalesce(m.subject, '')) @@ plainto_tsquery('simple', ")
                                .push_bind(t.to_string())
                                .push(")");
                        }
                    }
                    if let Some(ref from) = query.from {
                        for piece in from.split_whitespace() {
                            if !piece.is_empty() {
                                qb.push(" AND m.from_json ILIKE ")
                                    .push_bind(escape_like(piece))
                                    .push(" ESCAPE '\\'");
                            }
                        }
                    }
                    if let Some(ref to) = query.to {
                        for piece in to.split_whitespace() {
                            if !piece.is_empty() {
                                qb.push(" AND m.to_json ILIKE ")
                                    .push_bind(escape_like(piece))
                                    .push(" ESCAPE '\\'");
                            }
                        }
                    }
                    if let Some(ref body) = query.body {
                        let t = body.trim();
                        if !t.is_empty() && t.chars().any(char::is_alphanumeric) {
                            qb.push(" AND to_tsvector('simple', coalesce(m.body_text, '')) @@ plainto_tsquery('simple', ")
                                .push_bind(t.to_string())
                                .push(")");
                        }
                    }
                    if let Some(fid) = required_folder_id {
                        qb.push(" AND EXISTS (SELECT 1 FROM mail_message_folders mf WHERE mf.message_id = m.id AND mf.folder_id = ")
                            .push_bind(fid.to_string())
                            .push(")");
                    }
                    if !exclude_ids.is_empty() {
                        qb.push(" AND NOT EXISTS (SELECT 1 FROM mail_message_folders mf WHERE mf.message_id = m.id AND mf.folder_id IN (");
                        for (i, ex) in exclude_ids.iter().enumerate() {
                            if i > 0 {
                                qb.push(", ");
                            }
                            qb.push_bind(ex.clone());
                        }
                        qb.push("))");
                    }
                    if let Some(after) = query.after {
                        qb.push(" AND m.received_at >= ").push_bind(after);
                    }
                    if let Some(before) = query.before {
                        qb.push(" AND m.received_at < ").push_bind(before);
                    }
                    if let Some(has_att) = query.has_attachment {
                        qb.push(" AND m.has_attachment = ").push_bind(if has_att {
                            1i32
                        } else {
                            0i32
                        });
                    }
                };

                let mut count_qb =
                    QueryBuilder::<Postgres>::new("SELECT COUNT(*)::BIGINT FROM mail_messages m");
                build_where(&mut count_qb);
                let total: i64 = count_qb
                    .build_query_scalar()
                    .fetch_one(pool)
                    .await
                    .map_err(db_err)?;

                let mut select_qb = QueryBuilder::<Postgres>::new(
                    "SELECT m.id, m.rfc_message_id, m.from_json, m.to_json, m.subject, m.received_at, m.sent_at, m.sent_offset, m.preview, m.is_seen::BIGINT AS is_seen, m.is_flagged::BIGINT AS is_flagged, m.thread_id, m.has_attachment::BIGINT AS has_attachment FROM mail_messages m",
                );
                build_where(&mut select_qb);
                select_qb
                    .push(" ORDER BY m.received_at DESC, m.id DESC LIMIT ")
                    .push_bind(limit)
                    .push(" OFFSET ")
                    .push_bind(offset);

                let rows = select_qb.build().fetch_all(pool).await.map_err(db_err)?;
                let mut messages = Vec::with_capacity(rows.len());
                for row in rows {
                    let msg_id: String = row.get("id");
                    let labels = fetch_labels_pg(pool, &msg_id, label_ids).await?;
                    let from_list: Vec<EmailAddress> =
                        serde_json::from_str(row.get("from_json")).unwrap_or_default();
                    let to_list: Vec<EmailAddress> =
                        serde_json::from_str(row.get("to_json")).unwrap_or_default();
                    let sent_at: Option<i64> = row.get("sent_at");
                    let sent_offset: Option<String> = row.get("sent_offset");
                    let preview_raw: String = row.get("preview");
                    messages.push(MailSummary {
                        id: msg_id,
                        message_id: Some(row.get("rfc_message_id")),
                        from: from_list
                            .into_iter()
                            .next()
                            .map(|a| a.email)
                            .unwrap_or_default(),
                        to: to_list.into_iter().map(|a| a.email).collect(),
                        subject: row.get("subject"),
                        received_at: row.get("received_at"),
                        sent: sent_at.map(|at| MailSentDate {
                            at,
                            offset: sent_offset,
                        }),
                        preview: truncate_preview(&preview_raw, 240),
                        unread: row.get::<i64, _>("is_seen") == 0,
                        starred: row.get::<i64, _>("is_flagged") != 0,
                        thread_id: Some(row.get("thread_id")),
                        has_attachment: row.get::<i64, _>("has_attachment") != 0,
                        labels,
                    });
                }

                Ok(MailPage {
                    messages,
                    total: total.max(0) as u64,
                    position: query.position,
                })
            }
        }
    }
}

/// Escapes user-supplied search input into safe quoted FTS5 tokens joined by implicit AND.
/// Splits on whitespace and non-alphanumeric separator/operator characters to match SQLite FTS5
/// `unicode61` tokenization (e.g. `"MAT-01 Fast Local"` -> `["\"MAT\"", "\"01\"", "\"Fast\"", "\"Local\""]`).
pub fn escape_fts5_tokens(raw: &str) -> Vec<String> {
    raw.split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(|s| format!("\"{s}\""))
        .collect()
}

pub fn build_fts5_match_expr(query: &MailSearchQuery) -> Option<String> {
    let mut clauses = Vec::new();
    if let Some(ref s) = query.subject {
        let toks = escape_fts5_tokens(s);
        if !toks.is_empty() {
            clauses.push(format!("subject : {}", toks.join(" ")));
        }
    }
    if let Some(ref f) = query.from {
        let toks = escape_fts5_tokens(f);
        if !toks.is_empty() {
            clauses.push(format!("from_json : {}", toks.join(" ")));
        }
    }
    if let Some(ref t) = query.to {
        let toks = escape_fts5_tokens(t);
        if !toks.is_empty() {
            clauses.push(format!("to_json : {}", toks.join(" ")));
        }
    }
    if let Some(ref b) = query.body {
        let toks = escape_fts5_tokens(b);
        if !toks.is_empty() {
            clauses.push(format!("body_text : {}", toks.join(" ")));
        }
    }
    if let Some(ref txt) = query.text {
        let toks = escape_fts5_tokens(txt);
        if !toks.is_empty() {
            clauses.push(format!("({})", toks.join(" ")));
        }
    }
    if clauses.is_empty() {
        None
    } else {
        Some(clauses.join(" AND "))
    }
}

fn escape_like(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 4);
    out.push('%');
    for ch in raw.trim().chars() {
        match ch {
            '%' | '_' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out.push('%');
    out
}

#[async_trait]
impl SearchBackend for DbSearchBackend {
    fn kind(&self) -> SearchBackendKind {
        match self.store.db() {
            DbPool::Sqlite(_) => SearchBackendKind::SqliteFts5,
            DbPool::Postgres(_) => SearchBackendKind::PostgresGin,
        }
    }

    async fn search(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        query: &MailSearchQuery,
    ) -> Result<MailPage, MailError> {
        if let (Some(after), Some(before)) = (query.after, query.before) {
            if after > before {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "Search `after` timestamp must not exceed `before`.",
                ));
            }
        }

        let folders = self.store.list_folders(workspace_id, mailbox_id).await?;
        let label_ids: HashSet<String> = folders
            .iter()
            .filter(|f| f.role.is_none())
            .map(|f| f.id.clone())
            .collect();

        let spam_id = folders
            .iter()
            .find(|f| f.role == Some(FolderRole::Spam))
            .map(|f| f.id.clone());
        let trash_id = folders
            .iter()
            .find(|f| f.role == Some(FolderRole::Trash))
            .map(|f| f.id.clone());

        let (required_folder_id, exclude_ids): (Option<String>, Vec<String>) =
            if let Some(ref lbl) = query.label {
                let found = folders
                    .iter()
                    .find(|f| {
                        f.role.is_none() && (f.id == *lbl || f.name.eq_ignore_ascii_case(lbl))
                    })
                    .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Label not found."))?;
                let excl = [spam_id.clone(), trash_id.clone()]
                    .into_iter()
                    .flatten()
                    .collect();
                (Some(found.id.clone()), excl)
            } else {
                let folder_name = query
                    .folder
                    .as_deref()
                    .unwrap_or("inbox")
                    .trim()
                    .to_ascii_lowercase();
                if folder_name == "all" {
                    let excl = [spam_id.clone(), trash_id.clone()]
                        .into_iter()
                        .flatten()
                        .collect();
                    (None, excl)
                } else {
                    let fid = folders
                        .iter()
                        .find(|f| {
                            f.role
                                .map(|r| match r {
                                    FolderRole::Inbox => folder_name == "inbox",
                                    FolderRole::Sent => folder_name == "sent",
                                    FolderRole::Drafts => folder_name == "drafts",
                                    FolderRole::Archive => folder_name == "archive",
                                    FolderRole::Spam => {
                                        folder_name == "spam" || folder_name == "junk"
                                    }
                                    FolderRole::Trash => folder_name == "trash",
                                })
                                .unwrap_or(false)
                                || f.id.eq_ignore_ascii_case(&folder_name)
                                || f.name.eq_ignore_ascii_case(&folder_name)
                        })
                        .map(|f| f.id.clone());
                    let Some(fid) = fid else {
                        return Ok(MailPage {
                            messages: Vec::new(),
                            total: 0,
                            position: query.position,
                        });
                    };
                    let excl = if folder_name == "trash" {
                        vec![]
                    } else if folder_name == "spam" || folder_name == "junk" {
                        trash_id.into_iter().collect()
                    } else {
                        [spam_id, trash_id].into_iter().flatten().collect()
                    };
                    (Some(fid), excl)
                }
            };

        let is_drafts_query = query.label.is_none()
            && query
                .folder
                .as_deref()
                .is_some_and(|f| f.trim().eq_ignore_ascii_case("drafts"));

        if is_drafts_query {
            return self
                .search_drafts_and_folder_messages(
                    workspace_id,
                    mailbox_id,
                    query,
                    required_folder_id.as_deref(),
                    &exclude_ids,
                    &label_ids,
                )
                .await;
        }

        self.search_messages_only(
            workspace_id,
            mailbox_id,
            query,
            required_folder_id.as_deref(),
            &exclude_ids,
            &label_ids,
        )
        .await
    }

    async fn index_message(&self, _doc: &SearchIndexDoc) -> Result<(), MailError> {
        // SQLite FTS5 triggers and PostgreSQL GIN index automatically stay synced on INSERT/UPDATE.
        Ok(())
    }

    async fn delete_message(
        &self,
        _workspace_id: &str,
        _mailbox_id: &str,
        _message_id: &str,
    ) -> Result<(), MailError> {
        Ok(())
    }

    async fn rebuild_mailbox(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
    ) -> Result<u64, MailError> {
        match self.store.db() {
            DbPool::Sqlite(pool) => {
                let count: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(pool)
                .await
                .map_err(db_err)?;
                Ok(count.max(0) as u64)
            }
            DbPool::Postgres(pool) => {
                let count: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*)::BIGINT FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(pool)
                .await
                .map_err(db_err)?;
                Ok(count.max(0) as u64)
            }
        }
    }
}

async fn fetch_labels_sqlite(
    pool: &sqlx::SqlitePool,
    message_id: &str,
    label_ids: &HashSet<String>,
) -> Result<Vec<String>, MailError> {
    if label_ids.is_empty() {
        return Ok(Vec::new());
    }
    let fids: Vec<String> =
        sqlx::query_scalar("SELECT folder_id FROM mail_message_folders WHERE message_id = $1")
            .bind(message_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?;
    Ok(fids.into_iter().filter(|f| label_ids.contains(f)).collect())
}

async fn fetch_labels_pg(
    pool: &sqlx::PgPool,
    message_id: &str,
    label_ids: &HashSet<String>,
) -> Result<Vec<String>, MailError> {
    if label_ids.is_empty() {
        return Ok(Vec::new());
    }
    let fids: Vec<String> =
        sqlx::query_scalar("SELECT folder_id FROM mail_message_folders WHERE message_id = $1")
            .bind(message_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?;
    Ok(fids.into_iter().filter(|f| label_ids.contains(f)).collect())
}

fn db_err(e: sqlx::Error) -> MailError {
    MailError::new(ErrorCode::Internal, format!("Search DB error: {e}"))
}

fn parse_draft_to_addrs(to_json: &str) -> Vec<String> {
    if let Ok(list) = serde_json::from_str::<Vec<String>>(to_json) {
        return list;
    }
    serde_json::from_str::<Vec<EmailAddress>>(to_json)
        .unwrap_or_default()
        .into_iter()
        .map(|a| a.email)
        .collect()
}

fn decode_draft_summary_sqlite(row: &sqlx::sqlite::SqliteRow) -> MailSummary {
    let id: String = row.get("id");
    let body_text: String = row.get("body_text");
    let saved_at: i64 = row.get("saved_at");
    let to_json: String = row.get("to_json");
    let atts_json: String = row.get("attachments_json");
    let atts: Vec<MailAttachmentRef> = serde_json::from_str(&atts_json).unwrap_or_default();
    MailSummary {
        id: id.clone(),
        message_id: Some(row.get("rfc_message_id")),
        from: row.get("from_address"),
        to: parse_draft_to_addrs(&to_json),
        subject: row.get("subject"),
        received_at: saved_at,
        sent: Some(MailSentDate {
            at: saved_at,
            offset: None,
        }),
        preview: truncate_preview(&body_text, 240),
        unread: false,
        starred: false,
        thread_id: Some(id),
        has_attachment: !atts.is_empty(),
        labels: Vec::new(),
    }
}

fn decode_draft_summary_pg(row: &sqlx::postgres::PgRow) -> MailSummary {
    let id: String = row.get("id");
    let body_text: String = row.get("body_text");
    let saved_at: i64 = row.get("saved_at");
    let to_json: String = row.get("to_json");
    let atts_json: String = row.get("attachments_json");
    let atts: Vec<MailAttachmentRef> = serde_json::from_str(&atts_json).unwrap_or_default();
    MailSummary {
        id: id.clone(),
        message_id: Some(row.get("rfc_message_id")),
        from: row.get("from_address"),
        to: parse_draft_to_addrs(&to_json),
        subject: row.get("subject"),
        received_at: saved_at,
        sent: Some(MailSentDate {
            at: saved_at,
            offset: None,
        }),
        preview: truncate_preview(&body_text, 240),
        unread: false,
        starred: false,
        thread_id: Some(id),
        has_attachment: !atts.is_empty(),
        labels: Vec::new(),
    }
}
