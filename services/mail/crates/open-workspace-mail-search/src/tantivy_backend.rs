//! Optional Tantivy local full-text index backend (`feature = "tantivy-search"`).

use crate::{truncate_preview, SearchBackend, SearchBackendKind, SearchIndexDoc};
use async_trait::async_trait;
use open_workspace_mail_model::{
    EmailAddress, ErrorCode, FolderRole, MailError, MailPage, MailSearchQuery, MailSentDate,
    MailSummary,
};
use open_workspace_mail_store::{DbPool, MailStore};
use sqlx::Row;
use std::collections::HashSet;
use std::ops::Bound;
use std::path::Path;
use std::sync::Arc;
use tantivy::collector::{Count, TopDocs};
use tantivy::query::{BooleanQuery, Occur, Query, QueryParser, RangeQuery, TermQuery};
use tantivy::schema::{
    Field, IndexRecordOption, Schema, Value, FAST, INDEXED, STORED, STRING, TEXT,
};
use tantivy::{Index, IndexReader, IndexWriter, Order, ReloadPolicy, TantivyDocument, Term};
use tokio::sync::Mutex;

#[derive(Clone, Copy)]
struct Fields {
    message_id: Field,
    workspace_id: Field,
    mailbox_id: Field,
    thread_id: Field,
    rfc_message_id: Field,
    folder_ids: Field,
    labels: Field,
    subject: Field,
    body_text: Field,
    from: Field,
    to: Field,
    preview: Field,
    received_at: Field,
    sent_at: Field,
    sent_offset: Field,
    has_attachment: Field,
    is_seen: Field,
    is_flagged: Field,
}

pub struct TantivySearchBackend {
    store: Arc<MailStore>,
    index: Index,
    reader: IndexReader,
    writer: Mutex<IndexWriter>,
    fields: Fields,
}

impl TantivySearchBackend {
    pub fn open_or_create(store: Arc<MailStore>, dir: &Path) -> Result<Self, MailError> {
        std::fs::create_dir_all(dir).map_err(|e| {
            MailError::new(
                ErrorCode::Internal,
                format!("Failed to create Tantivy index dir: {e}"),
            )
        })?;
        let (schema, fields) = build_schema();
        let index = if dir.join("meta.json").exists() {
            Index::open_in_dir(dir)
        } else {
            Index::create_in_dir(dir, schema)
        }
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("Tantivy open failed: {e}")))?;
        Self::from_index(store, index, fields)
    }

    pub fn in_memory(store: Arc<MailStore>) -> Result<Self, MailError> {
        let (schema, fields) = build_schema();
        let index = Index::create_in_ram(schema);
        Self::from_index(store, index, fields)
    }

    fn from_index(store: Arc<MailStore>, index: Index, fields: Fields) -> Result<Self, MailError> {
        let writer = index.writer(32_000_000).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("Tantivy writer failed: {e}"))
        })?;
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()
            .map_err(|e| {
                MailError::new(ErrorCode::Internal, format!("Tantivy reader failed: {e}"))
            })?;
        Ok(Self {
            store,
            index,
            reader,
            writer: Mutex::new(writer),
            fields,
        })
    }

    fn build_doc(&self, doc: &SearchIndexDoc) -> TantivyDocument {
        let mut t_doc = TantivyDocument::new();
        t_doc.add_text(self.fields.message_id, &doc.message_id);
        t_doc.add_text(self.fields.workspace_id, &doc.workspace_id);
        t_doc.add_text(self.fields.mailbox_id, &doc.mailbox_id);
        t_doc.add_text(self.fields.thread_id, &doc.thread_id);
        t_doc.add_text(self.fields.rfc_message_id, &doc.rfc_message_id);
        for fid in &doc.folder_ids {
            t_doc.add_text(self.fields.folder_ids, fid);
        }
        for lbl in &doc.labels {
            t_doc.add_text(self.fields.labels, lbl);
        }
        t_doc.add_text(self.fields.subject, &doc.subject);
        t_doc.add_text(self.fields.body_text, &doc.body_text);
        t_doc.add_text(self.fields.from, &doc.from);
        for addr in &doc.to {
            t_doc.add_text(self.fields.to, addr);
        }
        t_doc.add_text(self.fields.preview, &doc.preview);
        t_doc.add_i64(self.fields.received_at, doc.received_at);
        if let Some(sa) = doc.sent_at {
            t_doc.add_i64(self.fields.sent_at, sa);
        }
        if let Some(ref off) = doc.sent_offset {
            t_doc.add_text(self.fields.sent_offset, off);
        }
        t_doc.add_u64(self.fields.has_attachment, u64::from(doc.has_attachment));
        t_doc.add_u64(self.fields.is_seen, u64::from(doc.is_seen));
        t_doc.add_u64(self.fields.is_flagged, u64::from(doc.is_flagged));
        t_doc
    }
}

fn build_schema() -> (Schema, Fields) {
    let mut b = Schema::builder();
    let message_id = b.add_text_field("message_id", STRING | STORED);
    let workspace_id = b.add_text_field("workspace_id", STRING);
    let mailbox_id = b.add_text_field("mailbox_id", STRING);
    let thread_id = b.add_text_field("thread_id", STRING | STORED);
    let rfc_message_id = b.add_text_field("rfc_message_id", STRING | STORED);
    let folder_ids = b.add_text_field("folder_ids", STRING | STORED);
    let labels = b.add_text_field("labels", STRING | STORED);
    let subject = b.add_text_field("subject", TEXT | STORED);
    let body_text = b.add_text_field("body_text", TEXT);
    let from = b.add_text_field("from", TEXT | STORED);
    let to = b.add_text_field("to", TEXT | STORED);
    let preview = b.add_text_field("preview", STORED);
    let received_at = b.add_i64_field("received_at", INDEXED | FAST | STORED);
    let sent_at = b.add_i64_field("sent_at", STORED);
    let sent_offset = b.add_text_field("sent_offset", STORED);
    let has_attachment = b.add_u64_field("has_attachment", INDEXED | STORED);
    let is_seen = b.add_u64_field("is_seen", STORED);
    let is_flagged = b.add_u64_field("is_flagged", STORED);
    (
        b.build(),
        Fields {
            message_id,
            workspace_id,
            mailbox_id,
            thread_id,
            rfc_message_id,
            folder_ids,
            labels,
            subject,
            body_text,
            from,
            to,
            preview,
            received_at,
            sent_at,
            sent_offset,
            has_attachment,
            is_seen,
            is_flagged,
        },
    )
}

#[async_trait]
impl SearchBackend for TantivySearchBackend {
    fn kind(&self) -> SearchBackendKind {
        SearchBackendKind::Tantivy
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
        let spam_id = folders
            .iter()
            .find(|f| f.role == Some(FolderRole::Spam))
            .map(|f| f.id.clone());
        let trash_id = folders
            .iter()
            .find(|f| f.role == Some(FolderRole::Trash))
            .map(|f| f.id.clone());

        let mut clauses: Vec<(Occur, Box<dyn Query>)> = vec![
            (
                Occur::Must,
                Box::new(TermQuery::new(
                    Term::from_field_text(self.fields.workspace_id, workspace_id),
                    IndexRecordOption::Basic,
                )),
            ),
            (
                Occur::Must,
                Box::new(TermQuery::new(
                    Term::from_field_text(self.fields.mailbox_id, mailbox_id),
                    IndexRecordOption::Basic,
                )),
            ),
        ];

        let add_excl = |clauses: &mut Vec<(Occur, Box<dyn Query>)>, fid: Option<String>| {
            if let Some(id) = fid {
                clauses.push((
                    Occur::MustNot,
                    Box::new(TermQuery::new(
                        Term::from_field_text(self.fields.folder_ids, &id),
                        IndexRecordOption::Basic,
                    )),
                ));
            }
        };

        if let Some(ref lbl) = query.label {
            let found = folders
                .iter()
                .find(|f| f.role.is_none() && (f.id == *lbl || f.name.eq_ignore_ascii_case(lbl)))
                .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Label not found."))?;
            clauses.push((
                Occur::Must,
                Box::new(TermQuery::new(
                    Term::from_field_text(self.fields.folder_ids, &found.id),
                    IndexRecordOption::Basic,
                )),
            ));
            add_excl(&mut clauses, spam_id);
            add_excl(&mut clauses, trash_id);
        } else {
            let folder_name = query
                .folder
                .as_deref()
                .unwrap_or("inbox")
                .trim()
                .to_ascii_lowercase();
            if folder_name == "all" {
                add_excl(&mut clauses, spam_id);
                add_excl(&mut clauses, trash_id);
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
                                FolderRole::Spam => folder_name == "spam" || folder_name == "junk",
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
                clauses.push((
                    Occur::Must,
                    Box::new(TermQuery::new(
                        Term::from_field_text(self.fields.folder_ids, &fid),
                        IndexRecordOption::Basic,
                    )),
                ));
                if folder_name != "trash" {
                    add_excl(&mut clauses, trash_id);
                    if folder_name != "spam" && folder_name != "junk" {
                        add_excl(&mut clauses, spam_id);
                    }
                }
            }
        }

        let mut add_text_clause = |fields: Vec<Field>, raw: &Option<String>| {
            if let Some(val) = raw {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    let mut qp = QueryParser::for_index(&self.index, fields);
                    qp.set_conjunction_by_default();
                    let (q, _) = qp.parse_query_lenient(trimmed);
                    clauses.push((Occur::Must, q));
                }
            }
        };

        add_text_clause(vec![self.fields.subject], &query.subject);
        add_text_clause(vec![self.fields.from], &query.from);
        add_text_clause(vec![self.fields.to], &query.to);
        add_text_clause(vec![self.fields.body_text], &query.body);
        add_text_clause(
            vec![
                self.fields.subject,
                self.fields.body_text,
                self.fields.from,
                self.fields.to,
            ],
            &query.text,
        );

        if query.after.is_some() || query.before.is_some() {
            let lower = match query.after {
                Some(a) => Bound::Included(Term::from_field_i64(self.fields.received_at, a)),
                None => Bound::Unbounded,
            };
            let upper = match query.before {
                Some(b) => Bound::Excluded(Term::from_field_i64(self.fields.received_at, b)),
                None => Bound::Unbounded,
            };
            clauses.push((Occur::Must, Box::new(RangeQuery::new(lower, upper))));
        }

        if let Some(has_att) = query.has_attachment {
            clauses.push((
                Occur::Must,
                Box::new(TermQuery::new(
                    Term::from_field_u64(self.fields.has_attachment, u64::from(has_att)),
                    IndexRecordOption::Basic,
                )),
            ));
        }

        let bool_q = BooleanQuery::new(clauses);
        let limit = query.limit.clamp(1, 500) as usize;
        let offset = query.position as usize;

        let searcher = self.reader.searcher();
        let (total, top_docs) = searcher
            .search(
                &bool_q,
                &(
                    Count,
                    TopDocs::with_limit(limit)
                        .and_offset(offset)
                        .order_by_fast_field::<i64>("received_at", Order::Desc),
                ),
            )
            .map_err(|e| {
                MailError::new(ErrorCode::Internal, format!("Tantivy search failed: {e}"))
            })?;

        let mut messages = Vec::with_capacity(top_docs.len());
        for (_, addr) in top_docs {
            let doc: TantivyDocument = searcher.doc(addr).map_err(|e| {
                MailError::new(ErrorCode::Internal, format!("Tantivy doc load failed: {e}"))
            })?;
            let get_str = |f: Field| {
                doc.get_first(f)
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string()
            };
            let to_list: Vec<String> = doc
                .get_all(self.fields.to)
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect();
            let labels: Vec<String> = doc
                .get_all(self.fields.labels)
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect();
            let received_at = doc
                .get_first(self.fields.received_at)
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let sent_at = doc.get_first(self.fields.sent_at).and_then(|v| v.as_i64());
            let sent_offset = doc
                .get_first(self.fields.sent_offset)
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let has_attachment = doc
                .get_first(self.fields.has_attachment)
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                != 0;
            let is_seen = doc
                .get_first(self.fields.is_seen)
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                != 0;
            let is_flagged = doc
                .get_first(self.fields.is_flagged)
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                != 0;
            let preview_raw = get_str(self.fields.preview);
            let rfc_id = get_str(self.fields.rfc_message_id);

            messages.push(MailSummary {
                id: get_str(self.fields.message_id),
                message_id: if rfc_id.is_empty() {
                    None
                } else {
                    Some(rfc_id)
                },
                from: get_str(self.fields.from),
                to: to_list,
                subject: get_str(self.fields.subject),
                received_at,
                sent: sent_at.map(|at| MailSentDate {
                    at,
                    offset: sent_offset,
                }),
                preview: truncate_preview(&preview_raw, 240),
                unread: !is_seen,
                starred: is_flagged,
                thread_id: Some(get_str(self.fields.thread_id)),
                has_attachment,
                labels,
            });
        }

        Ok(MailPage {
            messages,
            total: total as u64,
            position: query.position,
        })
    }

    async fn index_message(&self, doc: &SearchIndexDoc) -> Result<(), MailError> {
        let mut writer = self.writer.lock().await;
        writer.delete_term(Term::from_field_text(
            self.fields.message_id,
            &doc.message_id,
        ));
        writer
            .add_document(self.build_doc(doc))
            .map_err(|e| MailError::new(ErrorCode::Internal, format!("Tantivy add failed: {e}")))?;
        writer.commit().map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("Tantivy commit failed: {e}"))
        })?;
        self.reader.reload().map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("Tantivy reload failed: {e}"))
        })?;
        Ok(())
    }

    async fn delete_message(
        &self,
        _workspace_id: &str,
        _mailbox_id: &str,
        message_id: &str,
    ) -> Result<(), MailError> {
        let mut writer = self.writer.lock().await;
        writer.delete_term(Term::from_field_text(self.fields.message_id, message_id));
        writer.commit().map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("Tantivy commit failed: {e}"))
        })?;
        self.reader.reload().map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("Tantivy reload failed: {e}"))
        })?;
        Ok(())
    }

    async fn rebuild_mailbox(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
    ) -> Result<u64, MailError> {
        let folders = self.store.list_folders(workspace_id, mailbox_id).await?;
        let label_ids: HashSet<String> = folders
            .iter()
            .filter(|f| f.role.is_none())
            .map(|f| f.id.clone())
            .collect();

        let docs: Vec<SearchIndexDoc> = match self.store.db() {
            DbPool::Sqlite(pool) => {
                let rows = sqlx::query(
                    "SELECT id, thread_id, rfc_message_id, subject, body_text, from_json, to_json, preview,
                            received_at, sent_at, sent_offset, has_attachment, is_seen, is_flagged
                     FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_all(pool)
                .await
                .map_err(|e| MailError::new(ErrorCode::Internal, format!("DB error: {e}")))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    let msg_id: String = r.get("id");
                    let folder_ids: Vec<String> = sqlx::query_scalar(
                        "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(&msg_id)
                    .fetch_all(pool)
                    .await
                    .map_err(|e| MailError::new(ErrorCode::Internal, format!("DB error: {e}")))?;
                    let labels = folder_ids
                        .iter()
                        .filter(|f| label_ids.contains(*f))
                        .cloned()
                        .collect();
                    let from_list: Vec<EmailAddress> =
                        serde_json::from_str(r.get("from_json")).unwrap_or_default();
                    let to_list: Vec<EmailAddress> =
                        serde_json::from_str(r.get("to_json")).unwrap_or_default();
                    out.push(SearchIndexDoc {
                        message_id: msg_id,
                        workspace_id: workspace_id.to_string(),
                        mailbox_id: mailbox_id.to_string(),
                        thread_id: r.get("thread_id"),
                        rfc_message_id: r.get("rfc_message_id"),
                        folder_ids,
                        labels,
                        subject: r.get("subject"),
                        body_text: r.get("body_text"),
                        from: from_list
                            .into_iter()
                            .next()
                            .map(|a| a.email)
                            .unwrap_or_default(),
                        to: to_list.into_iter().map(|a| a.email).collect(),
                        preview: r.get("preview"),
                        received_at: r.get("received_at"),
                        sent_at: r.get("sent_at"),
                        sent_offset: r.get("sent_offset"),
                        has_attachment: r.get::<i64, _>("has_attachment") != 0,
                        is_seen: r.get::<i64, _>("is_seen") != 0,
                        is_flagged: r.get::<i64, _>("is_flagged") != 0,
                    });
                }
                out
            }
            DbPool::Postgres(pool) => {
                let rows = sqlx::query(
                    "SELECT id, thread_id, rfc_message_id, subject, body_text, from_json, to_json, preview,
                            received_at, sent_at, sent_offset, has_attachment::BIGINT AS has_attachment,
                            is_seen::BIGINT AS is_seen, is_flagged::BIGINT AS is_flagged
                     FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_all(pool)
                .await
                .map_err(|e| MailError::new(ErrorCode::Internal, format!("DB error: {e}")))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    let msg_id: String = r.get("id");
                    let folder_ids: Vec<String> = sqlx::query_scalar(
                        "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(&msg_id)
                    .fetch_all(pool)
                    .await
                    .map_err(|e| MailError::new(ErrorCode::Internal, format!("DB error: {e}")))?;
                    let labels = folder_ids
                        .iter()
                        .filter(|f| label_ids.contains(*f))
                        .cloned()
                        .collect();
                    let from_list: Vec<EmailAddress> =
                        serde_json::from_str(r.get("from_json")).unwrap_or_default();
                    let to_list: Vec<EmailAddress> =
                        serde_json::from_str(r.get("to_json")).unwrap_or_default();
                    out.push(SearchIndexDoc {
                        message_id: msg_id,
                        workspace_id: workspace_id.to_string(),
                        mailbox_id: mailbox_id.to_string(),
                        thread_id: r.get("thread_id"),
                        rfc_message_id: r.get("rfc_message_id"),
                        folder_ids,
                        labels,
                        subject: r.get("subject"),
                        body_text: r.get("body_text"),
                        from: from_list
                            .into_iter()
                            .next()
                            .map(|a| a.email)
                            .unwrap_or_default(),
                        to: to_list.into_iter().map(|a| a.email).collect(),
                        preview: r.get("preview"),
                        received_at: r.get("received_at"),
                        sent_at: r.get("sent_at"),
                        sent_offset: r.get("sent_offset"),
                        has_attachment: r.get::<i64, _>("has_attachment") != 0,
                        is_seen: r.get::<i64, _>("is_seen") != 0,
                        is_flagged: r.get::<i64, _>("is_flagged") != 0,
                    });
                }
                out
            }
        };

        let count = docs.len() as u64;
        let mut writer = self.writer.lock().await;
        writer.delete_term(Term::from_field_text(self.fields.mailbox_id, mailbox_id));
        for d in &docs {
            writer.add_document(self.build_doc(d)).map_err(|e| {
                MailError::new(ErrorCode::Internal, format!("Tantivy add failed: {e}"))
            })?;
        }
        writer.commit().map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("Tantivy commit failed: {e}"))
        })?;
        self.reader.reload().map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("Tantivy reload failed: {e}"))
        })?;
        Ok(count)
    }
}
