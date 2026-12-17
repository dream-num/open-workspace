//! Message ingest, deduplication, thread grouping/merging, queries, folder moves, and drafts.

use super::{
    acquire_sqlite_immediate, db_err, recompute_folder_counts_pg, recompute_folder_counts_sqlite,
    MailStore,
};
use crate::db::DbPool;
use bytes::Bytes;
use open_workspace_mail_mime::{
    extract_preview, is_reply_or_forward_subject, normalize_message_id, normalize_subject,
    parse_rfc5322, MimeLimits, ParsedMessage, THREAD_SUBJECT_FALLBACK_WINDOW_MS,
};
use open_workspace_mail_model::api::{
    DraftSaveResponse, LabelRequest, MarkRequest, MessageDetail, MoveRequest, StarRequest,
    ThreadResponse,
};
use open_workspace_mail_model::bus::{ArrivedEvent, ModseqEvent};
use open_workspace_mail_model::{
    EmailAddress, ErrorCode, FolderRole, MailAttachmentRef, MailError, MailPage, MailSentDate,
    MailSummary, OutgoingDraft,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::collections::{BTreeSet, HashSet};
use uuid::Uuid;

/// The subset used to search and cite a current message. No sibling messages or attachments.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMessage {
    id: String,
    subject: String,
    text: String,
    html: Option<String>,
    from: String,
    to: Vec<String>,
    cc: Vec<String>,
    bcc: Vec<String>,
    folders: Vec<String>,
    received_at: i64,
}

#[derive(Debug, Clone)]
pub struct IngestMessageInput {
    pub workspace_id: String,
    pub mailbox_id: String,
    pub folder_role: Option<FolderRole>,
    pub folder_id: Option<String>,
    pub raw_bytes: Vec<u8>,
    pub idempotency_key: Option<String>,
    pub received_at: i64,
    pub is_seen: bool,
    pub is_flagged: bool,
    pub is_draft: bool,
    pub is_answered: bool,
    pub ai_generated: bool,
    pub label_ids: Vec<String>,
    pub limits: MimeLimits,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngestMessageResult {
    pub message_id: String,
    pub rfc_message_id: String,
    pub thread_id: String,
    pub folder_id: String,
    pub imap_uid: i64,
    pub modseq: i64,
    pub duplicate: bool,
}

/// Identify identical wire messages across temporary SMTP failures and import retries.
pub fn message_digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

impl MailStore {
    pub async fn ingest_message(
        &self,
        input: IngestMessageInput,
    ) -> Result<IngestMessageResult, MailError> {
        let parsed = parse_rfc5322(&input.raw_bytes, &input.limits)?;
        self.ingest_parsed(input, parsed).await
    }

    /// Imports can be replayed after a lost response. Match the existing
    /// archive adapter's fallback ID without adding a header to the original.
    pub async fn ingest_import(
        &self,
        input: IngestMessageInput,
    ) -> Result<IngestMessageResult, MailError> {
        let mut parsed = parse_rfc5322(&input.raw_bytes, &input.limits)?;
        if parsed.generated_message_id {
            let digest = message_digest(&input.raw_bytes);
            parsed.message_id = format!("{}@imported.local", &digest[..24]);
        }
        self.ingest_parsed(input, parsed).await
    }

    async fn ingest_parsed(
        &self,
        input: IngestMessageInput,
        parsed: ParsedMessage,
    ) -> Result<IngestMessageResult, MailError> {
        let rfc_id = parsed.message_id.clone();

        let target_folder = if let Some(ref fid) = input.folder_id {
            self.get_folder_by_id(&input.workspace_id, &input.mailbox_id, fid)
                .await?
                .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Target folder not found."))?
        } else {
            let role = input.folder_role.unwrap_or(FolderRole::Inbox);
            self.get_folder_by_role(&input.workspace_id, &input.mailbox_id, role)
                .await?
                .ok_or_else(|| {
                    MailError::new(ErrorCode::NotFound, "Target role folder not found.")
                })?
        };

        // Fast-path idempotency check before storing blobs.
        // Scope RFC Message-ID deduplication to `target_folder.id` so a Sent copy
        // (e.g. self-send, mailing-list echo, or IMAP APPEND to INBOX) never silently
        // drops delivery into a different folder.
        if let Some(ref idem) = input.idempotency_key {
            if let Some(dup) = self
                .find_duplicate_by_idem(&input.workspace_id, &input.mailbox_id, idem)
                .await?
            {
                return Ok(dup);
            }
        } else if let Some(dup) = self
            .find_duplicate_by_rfc_id(
                &input.workspace_id,
                &input.mailbox_id,
                &rfc_id,
                &target_folder.id,
            )
            .await?
        {
            return Ok(dup);
        }

        let from_json = serde_json::to_string(&parsed.from).map_err(json_err)?;
        let to_json = serde_json::to_string(&parsed.to).map_err(json_err)?;
        let cc_json = serde_json::to_string(&parsed.cc).map_err(json_err)?;
        let bcc_json = serde_json::to_string(&parsed.bcc).map_err(json_err)?;
        let reply_to_json = serde_json::to_string(&parsed.reply_to).map_err(json_err)?;
        let in_reply_to_json = serde_json::to_string(&parsed.in_reply_to).map_err(json_err)?;
        let references_json = serde_json::to_string(&parsed.references).map_err(json_err)?;
        let languages_json = serde_json::to_string(&parsed.languages).map_err(json_err)?;
        let has_attachment = !parsed.attachments.is_empty();
        let ai_generated = input.ai_generated || parsed.ai_generated;
        let subject_norm = normalize_subject(&parsed.subject);
        let msg_uuid = Uuid::new_v4().to_string();
        let now = Self::now_ms();
        let raw_size = input.raw_bytes.len() as i64;

        // Store raw .eml and attachments in content-addressed blob storage.
        let raw_blob = self.store_blob("message/rfc822", &input.raw_bytes).await?;
        let mut att_blobs = Vec::with_capacity(parsed.attachments.len());
        let mut stored_blob_keys = vec![raw_blob.blob_key.clone()];
        for att in &parsed.attachments {
            let b = match self.store_blob(&att.content_type, &att.bytes).await {
                Ok(blob) => blob,
                Err(error) => {
                    let _ = self.release_blob_refs(&stored_blob_keys, now).await;
                    return Err(error);
                }
            };
            stored_blob_keys.push(b.blob_key.clone());
            att_blobs.push((att, b));
        }

        let mut candidate_refs: Vec<String> = Vec::new();
        for r in parsed.in_reply_to.iter().chain(parsed.references.iter()) {
            let norm = normalize_message_id(r);
            if !norm.is_empty() && !candidate_refs.contains(&norm) {
                candidate_refs.push(norm);
            }
        }

        // Each distinct folder gets exactly one new membership after deduplication.
        // Reserve its UID and counts together. Any failed link rolls back all three.
        const ALLOCATE_MEMBERSHIP: &str = "UPDATE mail_folders
            SET next_uid = next_uid + 1, total_count = total_count + 1,
                unread_count = unread_count + $2
            WHERE id = $1 AND workspace_id = $3 AND mailbox_id = $4
            RETURNING next_uid - 1";
        // A fresh thread starts with this message in the same transaction. Only
        // existing threads can have older replies or newly merged siblings.
        // Match the full mail_messages_thread index prefix for both aggregates.
        const REFRESH_THREAD: &str = "UPDATE mail_threads
            SET (message_count, last_received_at) = (
                SELECT CAST(COUNT(*) AS INTEGER), MAX(received_at) FROM mail_messages
                WHERE workspace_id = mail_threads.workspace_id AND mailbox_id = mail_threads.mailbox_id
                  AND thread_id = mail_threads.id
            )
            WHERE id = $1";
        let unread = i32::from(!input.is_seen);
        let res: Result<IngestMessageResult, IngestAbort> = match &self.db {
            DbPool::Sqlite(pool) => {
                let mut conn = match acquire_sqlite_immediate(pool).await {
                    Ok(conn) => conn,
                    Err(error) => {
                        let _ = self.release_blob_refs(&stored_blob_keys, now).await;
                        return Err(error);
                    }
                };

                let tx_res: Result<IngestTxOutcome, IngestAbort> = async {
                    // Transactional dedup check under immediate write lock.
                    if let Some(ref idem) = input.idempotency_key {
                        if let Some(dup) =
                            find_dup_idem_sqlite(&mut conn, &input.workspace_id, &input.mailbox_id, idem)
                                .await?
                        {
                            return Ok(IngestTxOutcome::Duplicate(dup));
                        }
                    } else if let Some(dup) = find_dup_rfc_sqlite(
                        &mut conn,
                        &input.workspace_id,
                        &input.mailbox_id,
                        &rfc_id,
                        &target_folder.id,
                    )
                    .await?
                    {
                        return Ok(IngestTxOutcome::Duplicate(dup));
                    }

                    // Quota check.
                    let mbx_row = sqlx::query(
                        "SELECT quota_bytes, used_bytes FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2",
                    )
                    .bind(&input.workspace_id)
                    .bind(&input.mailbox_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?
                    .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))?;
                    let quota: i64 = mbx_row.get("quota_bytes");
                    let used: i64 = mbx_row.get("used_bytes");
                    if quota > 0 && used.saturating_add(raw_size) > quota {
                        return Err(IngestAbort::Mail(MailError::new(
                            ErrorCode::Forbidden,
                            "Mailbox quota exceeded.",
                        )));
                    }

                    // Resolve / merge thread_id.
                    let (thread_id, new_thread) = resolve_and_merge_thread_sqlite(
                        &mut conn,
                        &input.workspace_id,
                        &input.mailbox_id,
                        &rfc_id,
                        &candidate_refs,
                        &parsed.subject,
                        &subject_norm,
                        input.received_at,
                    )
                    .await?;

                    let modseq: i64 = sqlx::query_scalar(
                        "UPDATE mail_mailboxes SET modseq = modseq + 1, used_bytes = used_bytes + $1, updated_at = $2
                         WHERE workspace_id = $3 AND id = $4 RETURNING modseq",
                    )
                    .bind(raw_size)
                    .bind(now)
                    .bind(&input.workspace_id)
                    .bind(&input.mailbox_id)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(db_err)?;

                    let insert_res = sqlx::query(
                        "INSERT INTO mail_messages (
                           id, workspace_id, mailbox_id, thread_id, rfc_message_id, idempotency_key,
                           in_reply_to_json, references_json, from_json, to_json, cc_json, bcc_json, reply_to_json,
                           subject, preview, body_text, received_at, sent_at, sent_offset, languages_json,
                           has_attachment, is_seen, is_flagged, is_draft, is_answered, ai_generated,
                           raw_blob_key, raw_size, modseq, created_at
                         ) VALUES (
                           $1, $2, $3, $4, $5, $6,
                           $7, $8, $9, $10, $11, $12, $13,
                           $14, $15, $16, $17, $18, $19, $20,
                           $21, $22, $23, $24, $25, $26,
                           $27, $28, $29, $30
                         )",
                    )
                    .bind(&msg_uuid)
                    .bind(&input.workspace_id)
                    .bind(&input.mailbox_id)
                    .bind(&thread_id)
                    .bind(&rfc_id)
                    .bind(&input.idempotency_key)
                    .bind(&in_reply_to_json)
                    .bind(&references_json)
                    .bind(&from_json)
                    .bind(&to_json)
                    .bind(&cc_json)
                    .bind(&bcc_json)
                    .bind(&reply_to_json)
                    .bind(&parsed.subject)
                    .bind(&parsed.preview)
                    .bind(&parsed.body_text)
                    .bind(input.received_at)
                    .bind(parsed.sent_at)
                    .bind(&parsed.sent_offset)
                    .bind(&languages_json)
                    .bind(if has_attachment { 1i64 } else { 0 })
                    .bind(if input.is_seen { 1i64 } else { 0 })
                    .bind(if input.is_flagged { 1i64 } else { 0 })
                    .bind(if input.is_draft { 1i64 } else { 0 })
                    .bind(if input.is_answered { 1i64 } else { 0 })
                    .bind(if ai_generated { 1i64 } else { 0 })
                    .bind(&raw_blob.blob_key)
                    .bind(raw_size)
                    .bind(modseq)
                    .bind(now)
                    .execute(&mut *conn)
                    .await;

                    if let Err(e) = insert_res {
                        return Err(IngestAbort::Sql(e));
                    }

                    for (att, blob) in &att_blobs {
                        let att_id = Uuid::new_v4().to_string();
                        sqlx::query(
                            "INSERT INTO mail_attachments (id, workspace_id, mailbox_id, message_id, part_id, filename, content_type, size, cid, is_inline, blob_key)
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
                        )
                        .bind(&att_id)
                        .bind(&input.workspace_id)
                        .bind(&input.mailbox_id)
                        .bind(&msg_uuid)
                        .bind(&att.part_id)
                        .bind(&att.filename)
                        .bind(&att.content_type)
                        .bind(att.size as i64)
                        .bind(&att.cid)
                        .bind(if att.is_inline { 1i64 } else { 0 })
                        .bind(&blob.blob_key)
                        .execute(&mut *conn)
                        .await
                        .map_err(db_err)?;
                    }

                    let mut folder_ids_to_link = vec![target_folder.id.clone()];
                    for lid in &input.label_ids {
                        if !folder_ids_to_link.contains(lid) {
                            folder_ids_to_link.push(lid.clone());
                        }
                    }

                    let mut primary_uid = 0i64;
                    for (idx, fid) in folder_ids_to_link.iter().enumerate() {
                        let uid: i64 = sqlx::query_scalar(ALLOCATE_MEMBERSHIP)
                            .bind(fid)
                            .bind(unread)
                            .bind(&input.workspace_id)
                            .bind(&input.mailbox_id)
                            .fetch_one(&mut *conn)
                            .await
                            .map_err(db_err)?;
                        if idx == 0 {
                            primary_uid = uid;
                        }
                        sqlx::query(
                            "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                             VALUES ($1, $2, $3, $4, $5, $6)",
                        )
                        .bind(&input.workspace_id)
                        .bind(&input.mailbox_id)
                        .bind(fid)
                        .bind(&msg_uuid)
                        .bind(uid)
                        .bind(now)
                        .execute(&mut *conn)
                        .await
                        .map_err(db_err)?;
                    }

                    if !new_thread {
                        sqlx::query(REFRESH_THREAD)
                            .bind(&thread_id)
                            .execute(&mut *conn)
                            .await
                            .map_err(db_err)?;
                    }

                    Ok(IngestTxOutcome::Inserted(IngestMessageResult {
                        message_id: msg_uuid.clone(),
                        rfc_message_id: rfc_id.clone(),
                        thread_id,
                        folder_id: target_folder.id.clone(),
                        imap_uid: primary_uid,
                        modseq,
                        duplicate: false,
                    }))
                }
                .await;

                match tx_res {
                    Ok(IngestTxOutcome::Inserted(ok)) => {
                        match sqlx::query("COMMIT").execute(&mut *conn).await {
                            Ok(_) => Ok(ok),
                            Err(e) => {
                                let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                                Err(IngestAbort::Mail(db_err(e)))
                            }
                        }
                    }
                    Ok(IngestTxOutcome::Duplicate(dup)) => {
                        let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                        Ok(dup)
                    }
                    Err(e) => {
                        let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                        Err(e)
                    }
                }
            }
            // Keep early errors inside the transaction result so the cleanup
            // below also releases staged blobs after a failed membership.
            DbPool::Postgres(pool) => async {
                let mut tx = pool.begin().await.map_err(db_err)?;

                // Lock the mailbox row first so concurrent ingest calls without idempotency_key
                // serialize before checking rfc_message_id deduplication.
                let mbx_opt = sqlx::query(
                    "SELECT quota_bytes, used_bytes FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
                )
                .bind(&input.workspace_id)
                .bind(&input.mailbox_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(db_err)?;
                let Some(mbx_row) = mbx_opt else {
                    tx.rollback().await.map_err(db_err)?;
                    return Err(IngestAbort::Mail(MailError::new(
                        ErrorCode::NotFound,
                        "Mailbox not found.",
                    )));
                };

                if let Some(ref idem) = input.idempotency_key {
                    if let Some(dup) =
                        find_dup_idem_pg(&mut tx, &input.workspace_id, &input.mailbox_id, idem)
                            .await?
                    {
                        tx.rollback().await.map_err(db_err)?;
                        return Ok(dup);
                    }
                } else if let Some(dup) = find_dup_rfc_pg(
                    &mut tx,
                    &input.workspace_id,
                    &input.mailbox_id,
                    &rfc_id,
                    &target_folder.id,
                )
                .await?
                {
                    tx.rollback().await.map_err(db_err)?;
                    return Ok(dup);
                }

                let quota: i64 = mbx_row.get("quota_bytes");
                let used: i64 = mbx_row.get("used_bytes");
                if quota > 0 && used.saturating_add(raw_size) > quota {
                    tx.rollback().await.map_err(db_err)?;
                    return Err(IngestAbort::Mail(MailError::new(
                        ErrorCode::Forbidden,
                        "Mailbox quota exceeded.",
                    )));
                }

                let (thread_id, new_thread) = resolve_and_merge_thread_pg(
                    &mut tx,
                    &input.workspace_id,
                    &input.mailbox_id,
                    &rfc_id,
                    &candidate_refs,
                    &parsed.subject,
                    &subject_norm,
                    input.received_at,
                )
                .await?;

                let modseq: i64 = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, used_bytes = used_bytes + $1, updated_at = $2
                     WHERE workspace_id = $3 AND id = $4 RETURNING modseq",
                )
                .bind(raw_size)
                .bind(now)
                .bind(&input.workspace_id)
                .bind(&input.mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;

                let insert_res = sqlx::query(
                    "INSERT INTO mail_messages (
                       id, workspace_id, mailbox_id, thread_id, rfc_message_id, idempotency_key,
                       in_reply_to_json, references_json, from_json, to_json, cc_json, bcc_json, reply_to_json,
                       subject, preview, body_text, received_at, sent_at, sent_offset, languages_json,
                       has_attachment, is_seen, is_flagged, is_draft, is_answered, ai_generated,
                       raw_blob_key, raw_size, modseq, created_at
                     ) VALUES (
                       $1, $2, $3, $4, $5, $6,
                       $7, $8, $9, $10, $11, $12, $13,
                       $14, $15, $16, $17, $18, $19, $20,
                       $21, $22, $23, $24, $25, $26,
                       $27, $28, $29, $30
                     )",
                )
                .bind(&msg_uuid)
                .bind(&input.workspace_id)
                .bind(&input.mailbox_id)
                .bind(&thread_id)
                .bind(&rfc_id)
                .bind(&input.idempotency_key)
                .bind(&in_reply_to_json)
                .bind(&references_json)
                .bind(&from_json)
                .bind(&to_json)
                .bind(&cc_json)
                .bind(&bcc_json)
                .bind(&reply_to_json)
                .bind(&parsed.subject)
                .bind(&parsed.preview)
                .bind(&parsed.body_text)
                .bind(input.received_at)
                .bind(parsed.sent_at)
                .bind(&parsed.sent_offset)
                .bind(&languages_json)
                .bind(if has_attachment { 1i32 } else { 0 })
                .bind(if input.is_seen { 1i32 } else { 0 })
                .bind(if input.is_flagged { 1i32 } else { 0 })
                .bind(if input.is_draft { 1i32 } else { 0 })
                .bind(if input.is_answered { 1i32 } else { 0 })
                .bind(if ai_generated { 1i32 } else { 0 })
                .bind(&raw_blob.blob_key)
                .bind(raw_size)
                .bind(modseq)
                .bind(now)
                .execute(&mut *tx)
                .await;

                if let Err(e) = insert_res {
                    let _ = tx.rollback().await;
                    Err(IngestAbort::Sql(e))
                } else {
                    for (att, blob) in &att_blobs {
                        let att_id = Uuid::new_v4().to_string();
                        sqlx::query(
                            "INSERT INTO mail_attachments (id, workspace_id, mailbox_id, message_id, part_id, filename, content_type, size, cid, is_inline, blob_key)
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
                        )
                        .bind(&att_id)
                        .bind(&input.workspace_id)
                        .bind(&input.mailbox_id)
                        .bind(&msg_uuid)
                        .bind(&att.part_id)
                        .bind(&att.filename)
                        .bind(&att.content_type)
                        .bind(att.size as i64)
                        .bind(&att.cid)
                        .bind(if att.is_inline { 1i32 } else { 0 })
                        .bind(&blob.blob_key)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                    }

                    let mut folder_ids_to_link = vec![target_folder.id.clone()];
                    for lid in &input.label_ids {
                        if !folder_ids_to_link.contains(lid) {
                            folder_ids_to_link.push(lid.clone());
                        }
                    }

                    let mut primary_uid = 0i64;
                    for (idx, fid) in folder_ids_to_link.iter().enumerate() {
                        let uid: i32 = sqlx::query_scalar(ALLOCATE_MEMBERSHIP)
                            .bind(fid)
                            .bind(unread)
                            .bind(&input.workspace_id)
                            .bind(&input.mailbox_id)
                            .fetch_one(&mut *tx)
                            .await
                            .map_err(db_err)?;
                        if idx == 0 {
                            primary_uid = uid as i64;
                        }
                        sqlx::query(
                            "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                             VALUES ($1, $2, $3, $4, $5, $6)",
                        )
                        .bind(&input.workspace_id)
                        .bind(&input.mailbox_id)
                        .bind(fid)
                        .bind(&msg_uuid)
                        .bind(uid)
                        .bind(now)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                    }

                    if !new_thread {
                        sqlx::query(REFRESH_THREAD)
                            .bind(&thread_id)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                    }

                    tx.commit().await.map_err(IngestAbort::Commit)?;
                    Ok(IngestMessageResult {
                        message_id: msg_uuid.clone(),
                        rfc_message_id: rfc_id.clone(),
                        thread_id,
                        folder_id: target_folder.id.clone(),
                        imap_uid: primary_uid,
                        modseq,
                        duplicate: false,
                    })
                }
            }.await,
        };

        let result = match res {
            Ok(dup) if dup.duplicate => {
                let _ = self.release_blob_refs(&stored_blob_keys, now).await;
                return Ok(dup);
            }
            Ok(ok) => ok,
            // A lost PostgreSQL commit reply may still mean the row is durable.
            // Never release blobs that could belong to a committed message.
            Err(IngestAbort::Commit(e)) => return Err(db_err(e)),
            Err(IngestAbort::Mail(e)) => {
                let _ = self.release_blob_refs(&stored_blob_keys, now).await;
                return Err(e);
            }
            Err(IngestAbort::Sql(e)) => {
                let _ = self.release_blob_refs(&stored_blob_keys, now).await;
                if let Some(ref idem) = input.idempotency_key {
                    let msg = e.to_string();
                    if msg.contains("UNIQUE")
                        || msg.contains("duplicate key")
                        || msg.contains("23505")
                    {
                        if let Some(dup) = self
                            .find_duplicate_by_idem(&input.workspace_id, &input.mailbox_id, idem)
                            .await?
                        {
                            return Ok(dup);
                        }
                    }
                }
                return Err(db_err(e));
            }
        };

        let _ = self
            .events
            .publish_modseq(
                &input.mailbox_id,
                &ModseqEvent {
                    folder_ids: vec![result.folder_id.clone()],
                    modseq: result.modseq,
                },
            )
            .await;

        if target_folder.role == Some(FolderRole::Inbox) {
            if let Ok(Some(mbx)) = self
                .get_mailbox_by_id(&input.workspace_id, &input.mailbox_id)
                .await
            {
                let _ = self
                    .events
                    .publish_arrived(
                        &input.workspace_id,
                        &ArrivedEvent {
                            mailbox_id: input.mailbox_id.clone(),
                            address: mbx.address,
                            message_id: result.message_id.clone(),
                            received_at: input.received_at,
                            modseq: result.modseq,
                        },
                    )
                    .await;
            }
        }

        Ok(result)
    }

    async fn find_duplicate_by_idem(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        idem: &str,
    ) -> Result<Option<IngestMessageResult>, MailError> {
        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut conn = pool.acquire().await.map_err(db_err)?;
                find_dup_idem_sqlite(&mut conn, workspace_id, mailbox_id, idem).await
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                find_dup_idem_pg(&mut tx, workspace_id, mailbox_id, idem).await
            }
        }
    }

    async fn find_duplicate_by_rfc_id(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        rfc_id: &str,
        folder_id: &str,
    ) -> Result<Option<IngestMessageResult>, MailError> {
        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut conn = pool.acquire().await.map_err(db_err)?;
                find_dup_rfc_sqlite(&mut conn, workspace_id, mailbox_id, rfc_id, folder_id).await
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                find_dup_rfc_pg(&mut tx, workspace_id, mailbox_id, rfc_id, folder_id).await
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn list_messages(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        folder: Option<&str>,
        role: Option<FolderRole>,
        label: Option<&str>,
        limit: u32,
        position: u32,
    ) -> Result<MailPage, MailError> {
        let folders = self.list_folders(workspace_id, mailbox_id).await?;
        let label_ids: HashSet<String> = folders
            .iter()
            .filter(|f| f.role.is_none())
            .map(|f| f.id.clone())
            .collect();

        let target_folder_id: Option<String> = if let Some(lbl) = label {
            let found = folders
                .iter()
                .find(|f| f.role.is_none() && (f.id == lbl || f.name.eq_ignore_ascii_case(lbl)))
                .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Label not found."))?;
            Some(found.id.clone())
        } else if let Some(r) = role {
            folders
                .iter()
                .find(|f| f.role == Some(r))
                .map(|f| f.id.clone())
        } else if let Some(fstr) = folder {
            let lower = fstr.trim().to_ascii_lowercase();
            if lower == "all" {
                None
            } else if let Some(r) = super::str_to_folder_role(&lower) {
                folders
                    .iter()
                    .find(|f| f.role == Some(r))
                    .map(|f| f.id.clone())
            } else {
                folders
                    .iter()
                    .find(|f| f.id == fstr || f.name.eq_ignore_ascii_case(fstr))
                    .map(|f| f.id.clone())
            }
        } else {
            folders
                .iter()
                .find(|f| f.role == Some(FolderRole::Inbox))
                .map(|f| f.id.clone())
        };

        let is_all = label.is_none()
            && role.is_none()
            && folder
                .map(|s| s.trim().eq_ignore_ascii_case("all"))
                .unwrap_or(false);

        if !is_all && target_folder_id.is_none() {
            return Ok(MailPage {
                messages: Vec::new(),
                total: 0,
                position,
            });
        }

        let spam_id = folders
            .iter()
            .find(|f| f.role == Some(FolderRole::Spam))
            .map(|f| f.id.clone())
            .unwrap_or_default();
        let trash_id = folders
            .iter()
            .find(|f| f.role == Some(FolderRole::Trash))
            .map(|f| f.id.clone())
            .unwrap_or_default();

        let limit_i64 = (limit.clamp(1, 500)) as i64;
        let offset_i64 = position as i64;

        let is_drafts_folder = label.is_none()
            && target_folder_id.as_ref().is_some_and(|fid| {
                folders
                    .iter()
                    .any(|f| &f.id == fid && f.role == Some(FolderRole::Drafts))
            });

        if is_drafts_folder {
            return self
                .list_drafts_and_folder_messages(
                    workspace_id,
                    mailbox_id,
                    target_folder_id.as_deref().unwrap_or_default(),
                    &label_ids,
                    limit_i64,
                    offset_i64,
                    position,
                )
                .await;
        }

        match &self.db {
            DbPool::Sqlite(pool) => {
                let (total, rows) = if let Some(ref fid) = target_folder_id {
                    let total: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*) FROM mail_messages m
                         JOIN mail_message_folders mf ON mf.message_id = m.id
                         WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND mf.folder_id = $3",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(fid)
                    .fetch_one(pool)
                    .await
                    .map_err(db_err)?;

                    let rows = sqlx::query(
                        "SELECT m.id, m.rfc_message_id, m.from_json, m.to_json, m.subject, m.received_at, m.sent_at, m.sent_offset, m.preview, m.is_seen, m.is_flagged, m.thread_id, m.has_attachment
                         FROM mail_messages m
                         JOIN mail_message_folders mf ON mf.message_id = m.id
                         WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND mf.folder_id = $3
                         ORDER BY m.received_at DESC, m.id DESC
                         LIMIT $4 OFFSET $5",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(fid)
                    .bind(limit_i64)
                    .bind(offset_i64)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                    (total, rows)
                } else {
                    let total: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*) FROM mail_messages m
                         WHERE m.workspace_id = $1 AND m.mailbox_id = $2
                           AND NOT EXISTS (
                             SELECT 1 FROM mail_message_folders mf
                             WHERE mf.message_id = m.id AND mf.folder_id IN ($3, $4)
                           )",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(&spam_id)
                    .bind(&trash_id)
                    .fetch_one(pool)
                    .await
                    .map_err(db_err)?;

                    let rows = sqlx::query(
                        "SELECT m.id, m.rfc_message_id, m.from_json, m.to_json, m.subject, m.received_at, m.sent_at, m.sent_offset, m.preview, m.is_seen, m.is_flagged, m.thread_id, m.has_attachment
                         FROM mail_messages m
                         WHERE m.workspace_id = $1 AND m.mailbox_id = $2
                           AND NOT EXISTS (
                             SELECT 1 FROM mail_message_folders mf
                             WHERE mf.message_id = m.id AND mf.folder_id IN ($3, $4)
                           )
                         ORDER BY m.received_at DESC, m.id DESC
                         LIMIT $5 OFFSET $6",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(&spam_id)
                    .bind(&trash_id)
                    .bind(limit_i64)
                    .bind(offset_i64)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                    (total, rows)
                };

                let mut summaries = Vec::with_capacity(rows.len());
                for row in rows {
                    let msg_id: String = row.get("id");
                    let labels = self.fetch_message_labels(&msg_id, &label_ids).await?;
                    summaries.push(decode_summary_sqlite(&row, labels));
                }
                Ok(MailPage {
                    messages: summaries,
                    total: total.max(0) as u64,
                    position,
                })
            }
            DbPool::Postgres(pool) => {
                let (total, rows) = if let Some(ref fid) = target_folder_id {
                    let total: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*)::BIGINT FROM mail_messages m
                         JOIN mail_message_folders mf ON mf.message_id = m.id
                         WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND mf.folder_id = $3",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(fid)
                    .fetch_one(pool)
                    .await
                    .map_err(db_err)?;

                    let rows = sqlx::query(
                        "SELECT m.id, m.rfc_message_id, m.from_json, m.to_json, m.subject, m.received_at, m.sent_at, m.sent_offset, m.preview, m.is_seen::BIGINT AS is_seen, m.is_flagged::BIGINT AS is_flagged, m.thread_id, m.has_attachment::BIGINT AS has_attachment
                         FROM mail_messages m
                         JOIN mail_message_folders mf ON mf.message_id = m.id
                         WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND mf.folder_id = $3
                         ORDER BY m.received_at DESC, m.id DESC
                         LIMIT $4 OFFSET $5",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(fid)
                    .bind(limit_i64)
                    .bind(offset_i64)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                    (total, rows)
                } else {
                    let total: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*)::BIGINT FROM mail_messages m
                         WHERE m.workspace_id = $1 AND m.mailbox_id = $2
                           AND NOT EXISTS (
                             SELECT 1 FROM mail_message_folders mf
                             WHERE mf.message_id = m.id AND mf.folder_id IN ($3, $4)
                           )",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(&spam_id)
                    .bind(&trash_id)
                    .fetch_one(pool)
                    .await
                    .map_err(db_err)?;

                    let rows = sqlx::query(
                        "SELECT m.id, m.rfc_message_id, m.from_json, m.to_json, m.subject, m.received_at, m.sent_at, m.sent_offset, m.preview, m.is_seen::BIGINT AS is_seen, m.is_flagged::BIGINT AS is_flagged, m.thread_id, m.has_attachment::BIGINT AS has_attachment
                         FROM mail_messages m
                         WHERE m.workspace_id = $1 AND m.mailbox_id = $2
                           AND NOT EXISTS (
                             SELECT 1 FROM mail_message_folders mf
                             WHERE mf.message_id = m.id AND mf.folder_id IN ($3, $4)
                           )
                         ORDER BY m.received_at DESC, m.id DESC
                         LIMIT $5 OFFSET $6",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(&spam_id)
                    .bind(&trash_id)
                    .bind(limit_i64)
                    .bind(offset_i64)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                    (total, rows)
                };

                let mut summaries = Vec::with_capacity(rows.len());
                for row in rows {
                    let msg_id: String = row.get("id");
                    let labels = self.fetch_message_labels(&msg_id, &label_ids).await?;
                    summaries.push(decode_summary_pg(&row, labels));
                }
                Ok(MailPage {
                    messages: summaries,
                    total: total.max(0) as u64,
                    position,
                })
            }
        }
    }

    pub async fn search_messages_by_id(
        &self,
        workspace: &str,
        mailbox: &str,
        ids: &[String],
    ) -> Result<Vec<SearchMessage>, MailError> {
        if ids.is_empty() || ids.len() > 20 {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Specify between one and twenty message IDs.",
            ));
        }
        // Resolve folder roles in the same snapshot as the body. Never return a blind
        // address for a received copy, even on the internal interface.
        const SELECT: &str = "SELECT m.id, m.subject, m.body_text, m.raw_blob_key, m.from_json,
               m.to_json, m.cc_json, m.bcc_json, m.received_at,
               EXISTS (SELECT 1 FROM mail_message_folders mf JOIN mail_folders f ON f.id = mf.folder_id
                       WHERE mf.workspace_id = $1 AND mf.mailbox_id = $2 AND mf.message_id = m.id AND f.role = 'sent')
               FROM mail_messages m WHERE m.workspace_id = $1 AND m.mailbox_id = $2
               AND NOT EXISTS (SELECT 1 FROM mail_message_folders mf JOIN mail_folders f ON f.id = mf.folder_id
                       WHERE mf.workspace_id = $1 AND mf.mailbox_id = $2 AND mf.message_id = m.id
                       AND f.role IN ('trash', 'spam', 'junk'))";
        type Row = (
            String,
            String,
            String,
            String,
            String,
            String,
            String,
            String,
            i64,
            bool,
        );
        let rows: Vec<Row> = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_as(&format!(
                "{SELECT} AND m.id IN (SELECT value FROM json_each($3))"
            ))
            .bind(workspace)
            .bind(mailbox)
            .bind(serde_json::json!(ids).to_string())
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
            DbPool::Postgres(pool) => sqlx::query_as(&format!("{SELECT} AND m.id = ANY($3)"))
                .bind(workspace)
                .bind(mailbox)
                .bind(ids)
                .fetch_all(pool)
                .await
                .map_err(db_err)?,
        };
        let emails = |json: &str| {
            serde_json::from_str::<Vec<EmailAddress>>(json)
                .unwrap_or_default()
                .into_iter()
                .map(|entry| entry.email)
                .collect::<Vec<_>>()
        };
        let mut results = Vec::with_capacity(rows.len());
        for (id, subject, text, key, from, to, cc, bcc, received_at, sent) in rows {
            let html = self.message_html(&key).await;
            results.push(SearchMessage {
                id,
                subject,
                text,
                html,
                received_at,
                from: emails(&from).into_iter().next().unwrap_or_default(),
                to: emails(&to),
                cc: emails(&cc),
                bcc: if sent { emails(&bcc) } else { vec![] },
                folders: if sent {
                    vec!["sent".to_string()]
                } else {
                    vec![]
                },
            });
        }
        Ok(results)
    }

    pub async fn get_message(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        message_id: &str,
    ) -> Result<Option<MessageDetail>, MailError> {
        let folders = self.list_folders(workspace_id, mailbox_id).await?;
        let label_ids: HashSet<String> = folders
            .iter()
            .filter(|f| f.role.is_none())
            .map(|f| f.id.clone())
            .collect();

        let row_opt = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query(
                "SELECT id, thread_id, rfc_message_id, mailbox_id, in_reply_to_json, references_json,
                        from_json, to_json, cc_json, bcc_json, reply_to_json, subject, preview, body_text,
                        received_at, sent_at, sent_offset, languages_json, has_attachment,
                        is_seen, is_flagged, is_draft, is_answered, ai_generated, raw_blob_key, raw_size, modseq
                 FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(message_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?
            .map(|r| extract_message_row_sqlite(&r)),
            DbPool::Postgres(pool) => sqlx::query(
                "SELECT id, thread_id, rfc_message_id, mailbox_id, in_reply_to_json, references_json,
                        from_json, to_json, cc_json, bcc_json, reply_to_json, subject, preview, body_text,
                        received_at, sent_at, sent_offset, languages_json, has_attachment::BIGINT AS has_attachment,
                        is_seen::BIGINT AS is_seen, is_flagged::BIGINT AS is_flagged, is_draft::BIGINT AS is_draft,
                        is_answered::BIGINT AS is_answered, ai_generated::BIGINT AS ai_generated, raw_blob_key, raw_size, modseq
                 FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(message_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?
            .map(|r| extract_message_row_pg(&r)),
        };

        let Some(row) = row_opt else {
            return self
                .get_draft_detail(workspace_id, mailbox_id, message_id)
                .await;
        };
        let detail = self.hydrate_message_detail(row, &label_ids).await?;
        Ok(Some(detail))
    }

    pub async fn get_thread(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        thread_or_msg_id: &str,
        mark_seen: bool,
    ) -> Result<Option<ThreadResponse>, MailError> {
        let resolved_thread_id: Option<String> = match &self.db {
            DbPool::Sqlite(pool) => {
                let direct: Option<String> = sqlx::query_scalar(
                    "SELECT id FROM mail_threads WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(thread_or_msg_id)
                .fetch_optional(pool)
                .await
                .map_err(db_err)?;
                if direct.is_some() {
                    direct
                } else {
                    sqlx::query_scalar(
                        "SELECT thread_id FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(thread_or_msg_id)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?
                }
            }
            DbPool::Postgres(pool) => {
                let direct: Option<String> = sqlx::query_scalar(
                    "SELECT id FROM mail_threads WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(thread_or_msg_id)
                .fetch_optional(pool)
                .await
                .map_err(db_err)?;
                if direct.is_some() {
                    direct
                } else {
                    sqlx::query_scalar(
                        "SELECT thread_id FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(thread_or_msg_id)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?
                }
            }
        };

        let Some(thread_id) = resolved_thread_id else {
            if let Some(detail) = self
                .get_draft_detail(workspace_id, mailbox_id, thread_or_msg_id)
                .await?
            {
                return Ok(Some(ThreadResponse {
                    thread_id: detail.thread_id.clone(),
                    subject: detail.subject.clone(),
                    messages: vec![detail],
                }));
            }
            return Ok(None);
        };

        let folders = self.list_folders(workspace_id, mailbox_id).await?;
        let label_ids: HashSet<String> = folders
            .iter()
            .filter(|f| f.role.is_none())
            .map(|f| f.id.clone())
            .collect();

        let rows = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query(
                "SELECT id, thread_id, rfc_message_id, mailbox_id, in_reply_to_json, references_json,
                        from_json, to_json, cc_json, bcc_json, reply_to_json, subject, preview, body_text,
                        received_at, sent_at, sent_offset, languages_json, has_attachment,
                        is_seen, is_flagged, is_draft, is_answered, ai_generated, raw_blob_key, raw_size, modseq
                 FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND thread_id = $3
                 ORDER BY received_at ASC, created_at ASC",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(&thread_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?
            .iter()
            .map(extract_message_row_sqlite)
            .collect::<Vec<_>>(),
            DbPool::Postgres(pool) => sqlx::query(
                "SELECT id, thread_id, rfc_message_id, mailbox_id, in_reply_to_json, references_json,
                        from_json, to_json, cc_json, bcc_json, reply_to_json, subject, preview, body_text,
                        received_at, sent_at, sent_offset, languages_json, has_attachment::BIGINT AS has_attachment,
                        is_seen::BIGINT AS is_seen, is_flagged::BIGINT AS is_flagged, is_draft::BIGINT AS is_draft,
                        is_answered::BIGINT AS is_answered, ai_generated::BIGINT AS ai_generated, raw_blob_key, raw_size, modseq
                 FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND thread_id = $3
                 ORDER BY received_at ASC, created_at ASC",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(&thread_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?
            .iter()
            .map(extract_message_row_pg)
            .collect::<Vec<_>>(),
        };

        if rows.is_empty() {
            return Ok(None);
        }

        let mut unseen_ids = Vec::new();
        let mut messages = Vec::with_capacity(rows.len());
        for r in rows {
            if mark_seen && !r.is_seen {
                unseen_ids.push(r.id.clone());
            }
            let mut detail = self.hydrate_message_detail(r, &label_ids).await?;
            if mark_seen {
                detail.is_seen = true;
            }
            messages.push(detail);
        }

        if mark_seen && !unseen_ids.is_empty() {
            self.mark_messages(
                workspace_id,
                mailbox_id,
                &MarkRequest {
                    message_ids: unseen_ids,
                    seen: true,
                },
            )
            .await?;
        }

        let subject = messages[0].subject.clone();
        Ok(Some(ThreadResponse {
            thread_id,
            subject,
            messages,
        }))
    }

    pub async fn get_raw_message(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        message_id: &str,
    ) -> Result<Option<Bytes>, MailError> {
        let blob_key: Option<String> = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_scalar(
                "SELECT raw_blob_key FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(message_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?,
            DbPool::Postgres(pool) => sqlx::query_scalar(
                "SELECT raw_blob_key FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(message_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?,
        };
        let Some(key) = blob_key else {
            return Ok(None);
        };
        let (raw, _) = self.get_blob_raw(&key).await?;
        Ok(Some(raw))
    }

    pub async fn mark_messages(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        req: &MarkRequest,
    ) -> Result<i64, MailError> {
        if req.message_ids.is_empty() {
            return self.current_modseq(workspace_id, mailbox_id).await;
        }
        let seen_val = if req.seen { 1 } else { 0 };
        let now = Self::now_ms();
        let mut touched_folders = BTreeSet::new();
        let modseq: i64;

        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                modseq = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;

                for mid in &req.message_ids {
                    let affected = sqlx::query(
                        "UPDATE mail_messages SET is_seen = $1, modseq = $2 WHERE workspace_id = $3 AND mailbox_id = $4 AND id = $5",
                    )
                    .bind(seen_val as i64)
                    .bind(modseq)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(mid)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?
                    .rows_affected();
                    if affected == 0 {
                        return Err(MailError::new(
                            ErrorCode::NotFound,
                            format!("Message {mid} not found."),
                        ));
                    }
                    let fids: Vec<String> = sqlx::query_scalar(
                        "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(mid)
                    .fetch_all(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    touched_folders.extend(fids);
                }
                for fid in &touched_folders {
                    recompute_folder_counts_sqlite(&mut tx, fid).await?;
                }
                tx.commit().await.map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                modseq = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;

                for mid in &req.message_ids {
                    let affected = sqlx::query(
                        "UPDATE mail_messages SET is_seen = $1, modseq = $2 WHERE workspace_id = $3 AND mailbox_id = $4 AND id = $5",
                    )
                    .bind(seen_val)
                    .bind(modseq)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(mid)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?
                    .rows_affected();
                    if affected == 0 {
                        return Err(MailError::new(
                            ErrorCode::NotFound,
                            format!("Message {mid} not found."),
                        ));
                    }
                    let fids: Vec<String> = sqlx::query_scalar(
                        "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(mid)
                    .fetch_all(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    touched_folders.extend(fids);
                }
                for fid in &touched_folders {
                    recompute_folder_counts_pg(&mut tx, fid).await?;
                }
                tx.commit().await.map_err(db_err)?;
            }
        }

        let _ = self
            .events
            .publish_modseq(
                mailbox_id,
                &ModseqEvent {
                    folder_ids: touched_folders.into_iter().collect(),
                    modseq,
                },
            )
            .await;
        Ok(modseq)
    }

    pub async fn star_messages(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        req: &StarRequest,
    ) -> Result<i64, MailError> {
        if req.message_ids.is_empty() {
            return self.current_modseq(workspace_id, mailbox_id).await;
        }
        let flagged_val = if req.flagged { 1 } else { 0 };
        let now = Self::now_ms();
        let modseq: i64 = match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                let modseq: i64 = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;
                for mid in &req.message_ids {
                    let affected = sqlx::query(
                        "UPDATE mail_messages SET is_flagged = $1, modseq = $2 WHERE workspace_id = $3 AND mailbox_id = $4 AND id = $5",
                    )
                    .bind(flagged_val as i64)
                    .bind(modseq)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(mid)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?
                    .rows_affected();
                    if affected == 0 {
                        return Err(MailError::new(
                            ErrorCode::NotFound,
                            format!("Message {mid} not found."),
                        ));
                    }
                }
                tx.commit().await.map_err(db_err)?;
                modseq
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                let modseq: i64 = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;
                for mid in &req.message_ids {
                    let affected = sqlx::query(
                        "UPDATE mail_messages SET is_flagged = $1, modseq = $2 WHERE workspace_id = $3 AND mailbox_id = $4 AND id = $5",
                    )
                    .bind(flagged_val)
                    .bind(modseq)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(mid)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?
                    .rows_affected();
                    if affected == 0 {
                        return Err(MailError::new(
                            ErrorCode::NotFound,
                            format!("Message {mid} not found."),
                        ));
                    }
                }
                tx.commit().await.map_err(db_err)?;
                modseq
            }
        };
        Ok(modseq)
    }

    pub async fn label_messages(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        req: &LabelRequest,
    ) -> Result<i64, MailError> {
        if req.message_ids.is_empty() {
            return self.current_modseq(workspace_id, mailbox_id).await;
        }
        let folders = self.list_folders(workspace_id, mailbox_id).await?;
        let label_set: HashSet<&str> = folders
            .iter()
            .filter(|f| f.role.is_none())
            .map(|f| f.id.as_str())
            .collect();
        for lid in req.add.iter().chain(req.remove.iter()) {
            if !label_set.contains(lid.as_str()) {
                return Err(MailError::new(
                    ErrorCode::NotFound,
                    format!("Label folder {lid} not found."),
                ));
            }
        }
        let archive_id = folders
            .iter()
            .find(|f| f.role == Some(FolderRole::Archive))
            .map(|f| f.id.clone());

        let now = Self::now_ms();
        let mut touched = BTreeSet::new();
        let modseq: i64;

        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                modseq = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;

                for mid in &req.message_ids {
                    for lid in &req.remove {
                        sqlx::query(
                            "DELETE FROM mail_message_folders WHERE mailbox_id = $1 AND folder_id = $2 AND message_id = $3",
                        )
                        .bind(mailbox_id)
                        .bind(lid)
                        .bind(mid)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        touched.insert(lid.clone());
                    }
                    for lid in &req.add {
                        let uid: i64 = sqlx::query_scalar(
                            "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                        )
                        .bind(lid)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        sqlx::query(
                            "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
                        )
                        .bind(workspace_id)
                        .bind(mailbox_id)
                        .bind(lid)
                        .bind(mid)
                        .bind(uid)
                        .bind(now)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        touched.insert(lid.clone());
                    }
                    let count: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*) FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(mid)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if count == 0 {
                        if let Some(ref arch) = archive_id {
                            let uid: i64 = sqlx::query_scalar(
                                "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                            )
                            .bind(arch)
                            .fetch_one(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            sqlx::query(
                                "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                                 VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
                            )
                            .bind(workspace_id)
                            .bind(mailbox_id)
                            .bind(arch)
                            .bind(mid)
                            .bind(uid)
                            .bind(now)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            touched.insert(arch.clone());
                        }
                    }
                    sqlx::query("UPDATE mail_messages SET modseq = $1 WHERE id = $2")
                        .bind(modseq)
                        .bind(mid)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                }
                for fid in &touched {
                    recompute_folder_counts_sqlite(&mut tx, fid).await?;
                }
                tx.commit().await.map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                modseq = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;

                for mid in &req.message_ids {
                    for lid in &req.remove {
                        sqlx::query(
                            "DELETE FROM mail_message_folders WHERE mailbox_id = $1 AND folder_id = $2 AND message_id = $3",
                        )
                        .bind(mailbox_id)
                        .bind(lid)
                        .bind(mid)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        touched.insert(lid.clone());
                    }
                    for lid in &req.add {
                        let uid: i32 = sqlx::query_scalar(
                            "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                        )
                        .bind(lid)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        sqlx::query(
                            "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
                        )
                        .bind(workspace_id)
                        .bind(mailbox_id)
                        .bind(lid)
                        .bind(mid)
                        .bind(uid)
                        .bind(now)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        touched.insert(lid.clone());
                    }
                    let count: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*)::BIGINT FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(mid)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if count == 0 {
                        if let Some(ref arch) = archive_id {
                            let uid: i32 = sqlx::query_scalar(
                                "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                            )
                            .bind(arch)
                            .fetch_one(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            sqlx::query(
                                "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                                 VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
                            )
                            .bind(workspace_id)
                            .bind(mailbox_id)
                            .bind(arch)
                            .bind(mid)
                            .bind(uid)
                            .bind(now)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            touched.insert(arch.clone());
                        }
                    }
                    sqlx::query("UPDATE mail_messages SET modseq = $1 WHERE id = $2")
                        .bind(modseq)
                        .bind(mid)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                }
                for fid in &touched {
                    recompute_folder_counts_pg(&mut tx, fid).await?;
                }
                tx.commit().await.map_err(db_err)?;
            }
        }
        Ok(modseq)
    }

    pub async fn move_messages(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        req: &MoveRequest,
    ) -> Result<i64, MailError> {
        if req.message_ids.is_empty() {
            return self.current_modseq(workspace_id, mailbox_id).await;
        }
        let folders = self.list_folders(workspace_id, mailbox_id).await?;
        let target = if let Some(ref fid) = req.to_folder_id {
            folders
                .iter()
                .find(|f| &f.id == fid)
                .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Target folder not found."))?
        } else if let Some(role) = req.to_role {
            folders
                .iter()
                .find(|f| f.role == Some(role))
                .ok_or_else(|| {
                    MailError::new(ErrorCode::NotFound, "Target role folder not found.")
                })?
        } else {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "MoveRequest requires to_folder_id or to_role.",
            ));
        };

        let system_folder_ids: Vec<String> = folders
            .iter()
            .filter(|f| f.role.is_some())
            .map(|f| f.id.clone())
            .collect();
        let now = Self::now_ms();
        let mut touched = BTreeSet::new();
        touched.insert(target.id.clone());
        let modseq: i64;

        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                modseq = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;

                for mid in &req.message_ids {
                    let exists: Option<String> = sqlx::query_scalar(
                        "SELECT id FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(mid)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if exists.is_none() {
                        return Err(MailError::new(
                            ErrorCode::NotFound,
                            format!("Message {mid} not found."),
                        ));
                    }

                    // Remove existing system folder memberships (preserving custom labels unless moving to custom folder).
                    let current_fids: Vec<String> = sqlx::query_scalar(
                        "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(mid)
                    .fetch_all(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    for fid in current_fids {
                        if system_folder_ids.contains(&fid) && fid != target.id {
                            sqlx::query(
                                "DELETE FROM mail_message_folders WHERE folder_id = $1 AND message_id = $2",
                            )
                            .bind(&fid)
                            .bind(mid)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            touched.insert(fid);
                        }
                    }

                    let already: Option<i64> = sqlx::query_scalar(
                        "SELECT imap_uid FROM mail_message_folders WHERE folder_id = $1 AND message_id = $2",
                    )
                    .bind(&target.id)
                    .bind(mid)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if already.is_none() {
                        let uid: i64 = sqlx::query_scalar(
                            "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                        )
                        .bind(&target.id)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        sqlx::query(
                            "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                             VALUES ($1, $2, $3, $4, $5, $6)",
                        )
                        .bind(workspace_id)
                        .bind(mailbox_id)
                        .bind(&target.id)
                        .bind(mid)
                        .bind(uid)
                        .bind(now)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                    }
                    sqlx::query("UPDATE mail_messages SET modseq = $1 WHERE id = $2")
                        .bind(modseq)
                        .bind(mid)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                }
                for fid in &touched {
                    recompute_folder_counts_sqlite(&mut tx, fid).await?;
                }
                tx.commit().await.map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                modseq = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;

                for mid in &req.message_ids {
                    let exists: Option<String> = sqlx::query_scalar(
                        "SELECT id FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(mid)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if exists.is_none() {
                        return Err(MailError::new(
                            ErrorCode::NotFound,
                            format!("Message {mid} not found."),
                        ));
                    }

                    let current_fids: Vec<String> = sqlx::query_scalar(
                        "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(mid)
                    .fetch_all(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    for fid in current_fids {
                        if system_folder_ids.contains(&fid) && fid != target.id {
                            sqlx::query(
                                "DELETE FROM mail_message_folders WHERE folder_id = $1 AND message_id = $2",
                            )
                            .bind(&fid)
                            .bind(mid)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            touched.insert(fid);
                        }
                    }

                    let already: Option<i32> = sqlx::query_scalar(
                        "SELECT imap_uid FROM mail_message_folders WHERE folder_id = $1 AND message_id = $2",
                    )
                    .bind(&target.id)
                    .bind(mid)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if already.is_none() {
                        let uid: i32 = sqlx::query_scalar(
                            "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                        )
                        .bind(&target.id)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        sqlx::query(
                            "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                             VALUES ($1, $2, $3, $4, $5, $6)",
                        )
                        .bind(workspace_id)
                        .bind(mailbox_id)
                        .bind(&target.id)
                        .bind(mid)
                        .bind(uid)
                        .bind(now)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                    }
                    sqlx::query("UPDATE mail_messages SET modseq = $1 WHERE id = $2")
                        .bind(modseq)
                        .bind(mid)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                }
                for fid in &touched {
                    recompute_folder_counts_pg(&mut tx, fid).await?;
                }
                tx.commit().await.map_err(db_err)?;
            }
        }

        let _ = self
            .events
            .publish_modseq(
                mailbox_id,
                &ModseqEvent {
                    folder_ids: touched.into_iter().collect(),
                    modseq,
                },
            )
            .await;
        Ok(modseq)
    }

    pub async fn expunge_folder(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        folder_id: &str,
        message_ids: &[String],
    ) -> Result<i64, MailError> {
        if message_ids.is_empty() {
            return self.current_modseq(workspace_id, mailbox_id).await;
        }
        let now = Self::now_ms();
        let mut released_blobs = Vec::new();
        let modseq: i64;

        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                modseq = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;

                for mid in message_ids {
                    sqlx::query(
                        "DELETE FROM mail_message_folders WHERE workspace_id = $1 AND mailbox_id = $2 AND folder_id = $3 AND message_id = $4",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(folder_id)
                    .bind(mid)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;

                    let remaining: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*) FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(mid)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if remaining == 0 {
                        if let Some((blob_key, raw_size, thread_id)) = sqlx::query_as::<_, (String, i64, String)>(
                            "SELECT raw_blob_key, raw_size, thread_id FROM mail_messages WHERE id = $1",
                        )
                        .bind(mid)
                        .fetch_optional(&mut *tx)
                        .await
                        .map_err(db_err)?
                        {
                            released_blobs.push(blob_key);
                            let att_blobs: Vec<String> = sqlx::query_scalar(
                                "SELECT blob_key FROM mail_attachments WHERE message_id = $1",
                            )
                            .bind(mid)
                            .fetch_all(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            released_blobs.extend(att_blobs);

                            sqlx::query("DELETE FROM mail_messages WHERE id = $1")
                                .bind(mid)
                                .execute(&mut *tx)
                                .await
                                .map_err(db_err)?;
                            sqlx::query(
                                "UPDATE mail_mailboxes SET used_bytes = MAX(0, used_bytes - $1) WHERE id = $2",
                            )
                            .bind(raw_size)
                            .bind(mailbox_id)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            let t_count: i64 = sqlx::query_scalar(
                                "SELECT COUNT(*) FROM mail_messages WHERE thread_id = $1",
                            )
                            .bind(&thread_id)
                            .fetch_one(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            if t_count == 0 {
                                sqlx::query("DELETE FROM mail_threads WHERE id = $1")
                                    .bind(&thread_id)
                                    .execute(&mut *tx)
                                    .await
                                    .map_err(db_err)?;
                            } else {
                                sqlx::query(
                                    "UPDATE mail_threads SET message_count = $1 WHERE id = $2",
                                )
                                .bind(t_count)
                                .bind(&thread_id)
                                .execute(&mut *tx)
                                .await
                                .map_err(db_err)?;
                            }
                        }
                    }
                }
                recompute_folder_counts_sqlite(&mut tx, folder_id).await?;
                tx.commit().await.map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                modseq = sqlx::query_scalar(
                    "UPDATE mail_mailboxes SET modseq = modseq + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 RETURNING modseq",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db_err)?;

                for mid in message_ids {
                    sqlx::query(
                        "DELETE FROM mail_message_folders WHERE workspace_id = $1 AND mailbox_id = $2 AND folder_id = $3 AND message_id = $4",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(folder_id)
                    .bind(mid)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;

                    let remaining: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*)::BIGINT FROM mail_message_folders WHERE message_id = $1",
                    )
                    .bind(mid)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if remaining == 0 {
                        if let Some((blob_key, raw_size, thread_id)) = sqlx::query_as::<_, (String, i64, String)>(
                            "SELECT raw_blob_key, raw_size, thread_id FROM mail_messages WHERE id = $1",
                        )
                        .bind(mid)
                        .fetch_optional(&mut *tx)
                        .await
                        .map_err(db_err)?
                        {
                            released_blobs.push(blob_key);
                            let att_blobs: Vec<String> = sqlx::query_scalar(
                                "SELECT blob_key FROM mail_attachments WHERE message_id = $1",
                            )
                            .bind(mid)
                            .fetch_all(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            released_blobs.extend(att_blobs);

                            sqlx::query("DELETE FROM mail_messages WHERE id = $1")
                                .bind(mid)
                                .execute(&mut *tx)
                                .await
                                .map_err(db_err)?;
                            sqlx::query(
                                "UPDATE mail_mailboxes SET used_bytes = GREATEST(0, used_bytes - $1) WHERE id = $2",
                            )
                            .bind(raw_size)
                            .bind(mailbox_id)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            let t_count: i64 = sqlx::query_scalar(
                                "SELECT COUNT(*)::BIGINT FROM mail_messages WHERE thread_id = $1",
                            )
                            .bind(&thread_id)
                            .fetch_one(&mut *tx)
                            .await
                            .map_err(db_err)?;
                            if t_count == 0 {
                                sqlx::query("DELETE FROM mail_threads WHERE id = $1")
                                    .bind(&thread_id)
                                    .execute(&mut *tx)
                                    .await
                                    .map_err(db_err)?;
                            } else {
                                sqlx::query(
                                    "UPDATE mail_threads SET message_count = $1 WHERE id = $2",
                                )
                                .bind(t_count as i32)
                                .bind(&thread_id)
                                .execute(&mut *tx)
                                .await
                                .map_err(db_err)?;
                            }
                        }
                    }
                }
                recompute_folder_counts_pg(&mut tx, folder_id).await?;
                tx.commit().await.map_err(db_err)?;
            }
        }

        if !released_blobs.is_empty() {
            self.release_blob_refs(&released_blobs, now).await?;
        }
        let _ = self
            .events
            .publish_modseq(
                mailbox_id,
                &ModseqEvent {
                    folder_ids: vec![folder_id.to_string()],
                    modseq,
                },
            )
            .await;
        Ok(modseq)
    }

    pub async fn save_draft(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        draft: &OutgoingDraft,
        draft_id: Option<&str>,
        replaces: Option<&str>,
    ) -> Result<DraftSaveResponse, MailError> {
        let id = draft_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let now = Self::now_ms();
        let to_json = serde_json::to_string(&draft.to).map_err(json_err)?;
        let cc_json = serde_json::to_string(&draft.cc).map_err(json_err)?;
        let bcc_json = serde_json::to_string(&draft.bcc).map_err(json_err)?;
        let refs_json = serde_json::to_string(&draft.references).map_err(json_err)?;
        let att_json = serde_json::to_string(&draft.attachments).map_err(json_err)?;
        let headers_json = serde_json::to_string(&draft.headers).map_err(json_err)?;
        let rfc_msg_id = normalize_message_id(&draft.message_id);

        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                if let Some(old_id) = replaces.filter(|s| !s.trim().is_empty() && *s != id) {
                    sqlx::query(
                        "DELETE FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(old_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                }
                let save_res = sqlx::query(
                    "INSERT INTO mail_drafts (
                       id, workspace_id, mailbox_id, rfc_message_id, from_address,
                       to_json, cc_json, bcc_json, subject, body_text, in_reply_to,
                       references_json, attachments_json, headers_json, ai_generated, saved_at
                     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
                     ON CONFLICT (id) DO UPDATE SET
                       rfc_message_id = excluded.rfc_message_id,
                       from_address = excluded.from_address,
                       to_json = excluded.to_json,
                       cc_json = excluded.cc_json,
                       bcc_json = excluded.bcc_json,
                       subject = excluded.subject,
                       body_text = excluded.body_text,
                       in_reply_to = excluded.in_reply_to,
                       references_json = excluded.references_json,
                       attachments_json = excluded.attachments_json,
                       headers_json = excluded.headers_json,
                       ai_generated = excluded.ai_generated,
                       saved_at = excluded.saved_at
                     WHERE mail_drafts.workspace_id = excluded.workspace_id AND mail_drafts.mailbox_id = excluded.mailbox_id",
                )
                .bind(&id)
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(&rfc_msg_id)
                .bind(&draft.from)
                .bind(&to_json)
                .bind(&cc_json)
                .bind(&bcc_json)
                .bind(&draft.subject)
                .bind(&draft.text)
                .bind(&draft.in_reply_to)
                .bind(&refs_json)
                .bind(&att_json)
                .bind(&headers_json)
                .bind(if draft.ai_generated { 1i64 } else { 0 })
                .bind(now)
                .execute(&mut *tx)
                .await
                .map_err(db_err)?;
                if save_res.rows_affected() == 0 {
                    let _ = tx.rollback().await;
                    return Err(MailError::new(
                        ErrorCode::Conflict,
                        "Draft ID belongs to another mailbox or workspace.",
                    ));
                }
                tx.commit().await.map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                if let Some(old_id) = replaces.filter(|s| !s.trim().is_empty() && *s != id) {
                    sqlx::query(
                        "DELETE FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(old_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                }
                let save_res = sqlx::query(
                    "INSERT INTO mail_drafts (
                       id, workspace_id, mailbox_id, rfc_message_id, from_address,
                       to_json, cc_json, bcc_json, subject, body_text, in_reply_to,
                       references_json, attachments_json, headers_json, ai_generated, saved_at
                     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
                     ON CONFLICT (id) DO UPDATE SET
                       rfc_message_id = EXCLUDED.rfc_message_id,
                       from_address = EXCLUDED.from_address,
                       to_json = EXCLUDED.to_json,
                       cc_json = EXCLUDED.cc_json,
                       bcc_json = EXCLUDED.bcc_json,
                       subject = EXCLUDED.subject,
                       body_text = EXCLUDED.body_text,
                       in_reply_to = EXCLUDED.in_reply_to,
                       references_json = EXCLUDED.references_json,
                       attachments_json = EXCLUDED.attachments_json,
                       headers_json = EXCLUDED.headers_json,
                       ai_generated = EXCLUDED.ai_generated,
                       saved_at = EXCLUDED.saved_at
                     WHERE mail_drafts.workspace_id = EXCLUDED.workspace_id AND mail_drafts.mailbox_id = EXCLUDED.mailbox_id",
                )
                .bind(&id)
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(&rfc_msg_id)
                .bind(&draft.from)
                .bind(&to_json)
                .bind(&cc_json)
                .bind(&bcc_json)
                .bind(&draft.subject)
                .bind(&draft.text)
                .bind(&draft.in_reply_to)
                .bind(&refs_json)
                .bind(&att_json)
                .bind(&headers_json)
                .bind(if draft.ai_generated { 1i32 } else { 0 })
                .bind(now)
                .execute(&mut *tx)
                .await
                .map_err(db_err)?;
                if save_res.rows_affected() == 0 {
                    let _ = tx.rollback().await;
                    return Err(MailError::new(
                        ErrorCode::Conflict,
                        "Draft ID belongs to another mailbox or workspace.",
                    ));
                }
                tx.commit().await.map_err(db_err)?;
            }
        }

        Ok(DraftSaveResponse {
            draft_id: id,
            message_id: rfc_msg_id,
            saved_at: now,
            attachments: draft.attachments.clone(),
        })
    }

    pub async fn get_draft(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        draft_id: &str,
    ) -> Result<Option<OutgoingDraft>, MailError> {
        let row_opt = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query(
                "SELECT rfc_message_id, from_address, to_json, cc_json, bcc_json, subject, body_text, in_reply_to, references_json, attachments_json, headers_json, ai_generated
                 FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(draft_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?
            .map(|r| (
                r.get::<String, _>("rfc_message_id"),
                r.get::<String, _>("from_address"),
                r.get::<String, _>("to_json"),
                r.get::<String, _>("cc_json"),
                r.get::<String, _>("bcc_json"),
                r.get::<String, _>("subject"),
                r.get::<String, _>("body_text"),
                r.get::<Option<String>, _>("in_reply_to"),
                r.get::<String, _>("references_json"),
                r.get::<String, _>("attachments_json"),
                r.get::<String, _>("headers_json"),
                r.get::<i64, _>("ai_generated") != 0,
            )),
            DbPool::Postgres(pool) => sqlx::query(
                "SELECT rfc_message_id, from_address, to_json, cc_json, bcc_json, subject, body_text, in_reply_to, references_json, attachments_json, headers_json, ai_generated::BIGINT AS ai_generated
                 FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(draft_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?
            .map(|r| (
                r.get::<String, _>("rfc_message_id"),
                r.get::<String, _>("from_address"),
                r.get::<String, _>("to_json"),
                r.get::<String, _>("cc_json"),
                r.get::<String, _>("bcc_json"),
                r.get::<String, _>("subject"),
                r.get::<String, _>("body_text"),
                r.get::<Option<String>, _>("in_reply_to"),
                r.get::<String, _>("references_json"),
                r.get::<String, _>("attachments_json"),
                r.get::<String, _>("headers_json"),
                r.get::<i64, _>("ai_generated") != 0,
            )),
        };

        let Some((
            message_id,
            from,
            to_j,
            cc_j,
            bcc_j,
            subject,
            text,
            in_reply_to,
            refs_j,
            atts_j,
            hdrs_j,
            ai_generated,
        )) = row_opt
        else {
            return Ok(None);
        };

        Ok(Some(OutgoingDraft {
            message_id,
            from,
            to: serde_json::from_str(&to_j).unwrap_or_default(),
            cc: serde_json::from_str(&cc_j).unwrap_or_default(),
            bcc: serde_json::from_str(&bcc_j).unwrap_or_default(),
            subject,
            text,
            in_reply_to,
            references: serde_json::from_str(&refs_j).unwrap_or_default(),
            attachments: serde_json::from_str(&atts_j).unwrap_or_default(),
            ai_generated,
            headers: serde_json::from_str(&hdrs_j).unwrap_or_default(),
        }))
    }

    pub async fn get_draft_detail(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        draft_id: &str,
    ) -> Result<Option<MessageDetail>, MailError> {
        let row_opt = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query(
                "SELECT rfc_message_id, from_address, to_json, cc_json, bcc_json, subject, body_text, in_reply_to, references_json, attachments_json, ai_generated, saved_at
                 FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(draft_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?
            .map(|r| (
                r.get::<String, _>("rfc_message_id"),
                r.get::<String, _>("from_address"),
                r.get::<String, _>("to_json"),
                r.get::<String, _>("cc_json"),
                r.get::<String, _>("bcc_json"),
                r.get::<String, _>("subject"),
                r.get::<String, _>("body_text"),
                r.get::<Option<String>, _>("in_reply_to"),
                r.get::<String, _>("references_json"),
                r.get::<String, _>("attachments_json"),
                r.get::<i64, _>("ai_generated") != 0,
                r.get::<i64, _>("saved_at"),
            )),
            DbPool::Postgres(pool) => sqlx::query(
                "SELECT rfc_message_id, from_address, to_json, cc_json, bcc_json, subject, body_text, in_reply_to, references_json, attachments_json, ai_generated::BIGINT AS ai_generated, saved_at
                 FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(draft_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?
            .map(|r| (
                r.get::<String, _>("rfc_message_id"),
                r.get::<String, _>("from_address"),
                r.get::<String, _>("to_json"),
                r.get::<String, _>("cc_json"),
                r.get::<String, _>("bcc_json"),
                r.get::<String, _>("subject"),
                r.get::<String, _>("body_text"),
                r.get::<Option<String>, _>("in_reply_to"),
                r.get::<String, _>("references_json"),
                r.get::<String, _>("attachments_json"),
                r.get::<i64, _>("ai_generated") != 0,
                r.get::<i64, _>("saved_at"),
            )),
        };

        let Some((
            rfc_message_id,
            from_address,
            to_j,
            cc_j,
            bcc_j,
            subject,
            body_text,
            in_reply_to,
            refs_j,
            atts_j,
            ai_generated,
            saved_at,
        )) = row_opt
        else {
            return Ok(None);
        };

        let folder_ids: Vec<String> = self
            .get_folder_by_role(workspace_id, mailbox_id, FolderRole::Drafts)
            .await?
            .map(|f| vec![f.id])
            .unwrap_or_default();

        let attachments: Vec<MailAttachmentRef> = serde_json::from_str(&atts_j).unwrap_or_default();
        let has_attachment = !attachments.is_empty();
        let raw_size = body_text.len() as u64;
        let preview = extract_preview(&body_text, 256);

        Ok(Some(MessageDetail {
            id: draft_id.to_string(),
            thread_id: draft_id.to_string(),
            message_id: rfc_message_id,
            mailbox_id: mailbox_id.to_string(),
            folder_ids,
            labels: Vec::new(),
            from: if from_address.is_empty() {
                Vec::new()
            } else {
                vec![EmailAddress {
                    email: from_address,
                    name: None,
                }]
            },
            to: parse_draft_addr_list(&to_j),
            cc: parse_draft_addr_list(&cc_j),
            bcc: parse_draft_addr_list(&bcc_j),
            reply_to: Vec::new(),
            in_reply_to: in_reply_to.into_iter().filter(|s| !s.is_empty()).collect(),
            references: serde_json::from_str(&refs_j).unwrap_or_default(),
            subject,
            preview,
            body_text,
            body_html: None,
            received_at: saved_at,
            sent_at: Some(saved_at),
            sent_offset: None,
            languages: Vec::new(),
            has_attachment,
            attachments,
            is_seen: true,
            is_flagged: false,
            is_draft: true,
            is_answered: false,
            ai_generated,
            raw_size,
            modseq: 0,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn list_drafts_and_folder_messages(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        drafts_folder_id: &str,
        label_ids: &HashSet<String>,
        limit_i64: i64,
        offset_i64: i64,
        position: u32,
    ) -> Result<MailPage, MailError> {
        let fetch_limit = offset_i64.saturating_add(limit_i64);
        let mut combined: Vec<MailSummary> = Vec::new();
        let total_count: i64;

        match &self.db {
            DbPool::Sqlite(pool) => {
                let drafts_total: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(pool)
                .await
                .map_err(db_err)?;

                let msgs_total: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM mail_messages m
                     JOIN mail_message_folders mf ON mf.message_id = m.id
                     WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND mf.folder_id = $3",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(drafts_folder_id)
                .fetch_one(pool)
                .await
                .map_err(db_err)?;
                total_count = drafts_total + msgs_total;

                let draft_rows = sqlx::query(
                    "SELECT id, rfc_message_id, from_address, to_json, subject, body_text, attachments_json, saved_at
                     FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2
                     ORDER BY saved_at DESC, id DESC LIMIT $3",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(fetch_limit)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;

                for r in draft_rows {
                    let id: String = r.get("id");
                    let body_text: String = r.get("body_text");
                    let saved_at: i64 = r.get("saved_at");
                    let to_j: String = r.get("to_json");
                    let atts_j: String = r.get("attachments_json");
                    let atts: Vec<MailAttachmentRef> =
                        serde_json::from_str(&atts_j).unwrap_or_default();
                    combined.push(MailSummary {
                        id: id.clone(),
                        message_id: Some(r.get("rfc_message_id")),
                        from: r.get("from_address"),
                        to: parse_draft_addr_list(&to_j)
                            .into_iter()
                            .map(|a| a.email)
                            .collect(),
                        subject: r.get("subject"),
                        received_at: saved_at,
                        sent: Some(MailSentDate {
                            at: saved_at,
                            offset: None,
                        }),
                        preview: extract_preview(&body_text, 240),
                        unread: false,
                        starred: false,
                        thread_id: Some(id),
                        has_attachment: !atts.is_empty(),
                        labels: Vec::new(),
                    });
                }

                let msg_rows = sqlx::query(
                    "SELECT m.id, m.rfc_message_id, m.from_json, m.to_json, m.subject, m.received_at, m.sent_at, m.sent_offset, m.preview, m.is_seen, m.is_flagged, m.thread_id, m.has_attachment
                     FROM mail_messages m
                     JOIN mail_message_folders mf ON mf.message_id = m.id
                     WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND mf.folder_id = $3
                     ORDER BY m.received_at DESC, m.id DESC LIMIT $4",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(drafts_folder_id)
                .bind(fetch_limit)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;

                for row in msg_rows {
                    let msg_id: String = row.get("id");
                    let labels = self.fetch_message_labels(&msg_id, label_ids).await?;
                    combined.push(decode_summary_sqlite(&row, labels));
                }
            }
            DbPool::Postgres(pool) => {
                let drafts_total: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*)::BIGINT FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(pool)
                .await
                .map_err(db_err)?;

                let msgs_total: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*)::BIGINT FROM mail_messages m
                     JOIN mail_message_folders mf ON mf.message_id = m.id
                     WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND mf.folder_id = $3",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(drafts_folder_id)
                .fetch_one(pool)
                .await
                .map_err(db_err)?;
                total_count = drafts_total + msgs_total;

                let draft_rows = sqlx::query(
                    "SELECT id, rfc_message_id, from_address, to_json, subject, body_text, attachments_json, saved_at
                     FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2
                     ORDER BY saved_at DESC, id DESC LIMIT $3",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(fetch_limit)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;

                for r in draft_rows {
                    let id: String = r.get("id");
                    let body_text: String = r.get("body_text");
                    let saved_at: i64 = r.get("saved_at");
                    let to_j: String = r.get("to_json");
                    let atts_j: String = r.get("attachments_json");
                    let atts: Vec<MailAttachmentRef> =
                        serde_json::from_str(&atts_j).unwrap_or_default();
                    combined.push(MailSummary {
                        id: id.clone(),
                        message_id: Some(r.get("rfc_message_id")),
                        from: r.get("from_address"),
                        to: parse_draft_addr_list(&to_j)
                            .into_iter()
                            .map(|a| a.email)
                            .collect(),
                        subject: r.get("subject"),
                        received_at: saved_at,
                        sent: Some(MailSentDate {
                            at: saved_at,
                            offset: None,
                        }),
                        preview: extract_preview(&body_text, 240),
                        unread: false,
                        starred: false,
                        thread_id: Some(id),
                        has_attachment: !atts.is_empty(),
                        labels: Vec::new(),
                    });
                }

                let msg_rows = sqlx::query(
                    "SELECT m.id, m.rfc_message_id, m.from_json, m.to_json, m.subject, m.received_at, m.sent_at, m.sent_offset, m.preview, m.is_seen::BIGINT AS is_seen, m.is_flagged::BIGINT AS is_flagged, m.thread_id, m.has_attachment::BIGINT AS has_attachment
                     FROM mail_messages m
                     JOIN mail_message_folders mf ON mf.message_id = m.id
                     WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND mf.folder_id = $3
                     ORDER BY m.received_at DESC, m.id DESC LIMIT $4",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(drafts_folder_id)
                .bind(fetch_limit)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;

                for row in msg_rows {
                    let msg_id: String = row.get("id");
                    let labels = self.fetch_message_labels(&msg_id, label_ids).await?;
                    combined.push(decode_summary_pg(&row, labels));
                }
            }
        }

        combined.sort_by(|a, b| {
            b.received_at
                .cmp(&a.received_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        let start = (offset_i64 as usize).min(combined.len());
        let end = (start + limit_i64 as usize).min(combined.len());
        Ok(MailPage {
            messages: combined[start..end].to_vec(),
            total: total_count.max(0) as u64,
            position,
        })
    }

    pub async fn discard_draft(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        draft_id: &str,
    ) -> Result<(), MailError> {
        let sql = "DELETE FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3";
        match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query(sql)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(draft_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                sqlx::query(sql)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(draft_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
        }
        Ok(())
    }

    pub(super) async fn current_modseq(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
    ) -> Result<i64, MailError> {
        let val: Option<i64> = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_scalar(
                "SELECT modseq FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?,
            DbPool::Postgres(pool) => sqlx::query_scalar(
                "SELECT modseq FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?,
        };
        val.ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))
    }

    async fn fetch_message_labels(
        &self,
        message_id: &str,
        label_ids: &HashSet<String>,
    ) -> Result<Vec<String>, MailError> {
        if label_ids.is_empty() {
            return Ok(Vec::new());
        }
        let fids: Vec<String> = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_scalar(
                "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
            )
            .bind(message_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
            DbPool::Postgres(pool) => sqlx::query_scalar(
                "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
            )
            .bind(message_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
        };
        Ok(fids.into_iter().filter(|f| label_ids.contains(f)).collect())
    }

    async fn message_html(&self, key: &str) -> Option<String> {
        let (raw, _) = self.get_blob_raw(key).await.ok()?;
        parse_rfc5322(&raw, &MimeLimits::default()).ok()?.body_html
    }

    async fn hydrate_message_detail(
        &self,
        row: ExtractedMessageRow,
        label_ids: &HashSet<String>,
    ) -> Result<MessageDetail, MailError> {
        let folder_ids: Vec<String> = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_scalar(
                "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
            )
            .bind(&row.id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
            DbPool::Postgres(pool) => sqlx::query_scalar(
                "SELECT folder_id FROM mail_message_folders WHERE message_id = $1",
            )
            .bind(&row.id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
        };
        let labels: Vec<String> = folder_ids
            .iter()
            .filter(|f| label_ids.contains(*f))
            .cloned()
            .collect();

        let attachments = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query(
                "SELECT blob_key, filename, content_type, size, cid, is_inline
                 FROM mail_attachments WHERE message_id = $1 ORDER BY part_id ASC",
            )
            .bind(&row.id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?
            .into_iter()
            .map(|r| MailAttachmentRef {
                blob_id: r.get("blob_key"),
                name: r.get("filename"),
                content_type: r.get("content_type"),
                size: r.get::<i64, _>("size").max(0) as u64,
                cid: r.get("cid"),
                inline: if r.get::<i64, _>("is_inline") != 0 {
                    Some(true)
                } else {
                    None
                },
            })
            .collect::<Vec<_>>(),
            DbPool::Postgres(pool) => sqlx::query(
                "SELECT blob_key, filename, content_type, size, cid, is_inline::BIGINT AS is_inline
                 FROM mail_attachments WHERE message_id = $1 ORDER BY part_id ASC",
            )
            .bind(&row.id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?
            .into_iter()
            .map(|r| MailAttachmentRef {
                blob_id: r.get("blob_key"),
                name: r.get("filename"),
                content_type: r.get("content_type"),
                size: r.get::<i64, _>("size").max(0) as u64,
                cid: r.get("cid"),
                inline: if r.get::<i64, _>("is_inline") != 0 {
                    Some(true)
                } else {
                    None
                },
            })
            .collect::<Vec<_>>(),
        };

        // Hydrate `body_html` on-demand from `raw_blob_key` (`mail_messages` has no `body_html` column).
        let body_html = self.message_html(&row.raw_blob_key).await;

        Ok(MessageDetail {
            id: row.id,
            thread_id: row.thread_id,
            message_id: row.rfc_message_id,
            mailbox_id: row.mailbox_id,
            folder_ids,
            labels,
            from: serde_json::from_str(&row.from_json).unwrap_or_default(),
            to: serde_json::from_str(&row.to_json).unwrap_or_default(),
            cc: serde_json::from_str(&row.cc_json).unwrap_or_default(),
            bcc: serde_json::from_str(&row.bcc_json).unwrap_or_default(),
            reply_to: serde_json::from_str(&row.reply_to_json).unwrap_or_default(),
            in_reply_to: serde_json::from_str(&row.in_reply_to_json).unwrap_or_default(),
            references: serde_json::from_str(&row.references_json).unwrap_or_default(),
            subject: row.subject,
            preview: row.preview,
            body_text: row.body_text,
            body_html,
            received_at: row.received_at,
            sent_at: row.sent_at,
            sent_offset: row.sent_offset,
            languages: serde_json::from_str(&row.languages_json).unwrap_or_default(),
            has_attachment: row.has_attachment,
            attachments,
            is_seen: row.is_seen,
            is_flagged: row.is_flagged,
            is_draft: row.is_draft,
            is_answered: row.is_answered,
            ai_generated: row.ai_generated,
            raw_size: row.raw_size.max(0) as u64,
            modseq: row.modseq,
        })
    }
}

enum IngestTxOutcome {
    Inserted(IngestMessageResult),
    Duplicate(IngestMessageResult),
}

enum IngestAbort {
    Commit(sqlx::Error),
    Mail(MailError),
    Sql(sqlx::Error),
}

impl From<MailError> for IngestAbort {
    fn from(e: MailError) -> Self {
        Self::Mail(e)
    }
}

fn json_err(e: serde_json::Error) -> MailError {
    MailError::new(
        ErrorCode::Internal,
        format!("JSON serialization error: {e}"),
    )
}

async fn find_dup_idem_sqlite(
    conn: &mut sqlx::SqliteConnection,
    workspace_id: &str,
    mailbox_id: &str,
    idem: &str,
) -> Result<Option<IngestMessageResult>, MailError> {
    let row = sqlx::query(
        "SELECT m.id, m.rfc_message_id, m.thread_id, m.modseq,
                COALESCE(mf.folder_id, '') AS folder_id, COALESCE(mf.imap_uid, 0) AS imap_uid
         FROM mail_messages m
         LEFT JOIN mail_message_folders mf ON mf.message_id = m.id
         WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND m.idempotency_key = $3
         LIMIT 1",
    )
    .bind(workspace_id)
    .bind(mailbox_id)
    .bind(idem)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;

    Ok(row.map(|r| IngestMessageResult {
        message_id: r.get("id"),
        rfc_message_id: r.get("rfc_message_id"),
        thread_id: r.get("thread_id"),
        folder_id: r.get("folder_id"),
        imap_uid: r.get("imap_uid"),
        modseq: r.get("modseq"),
        duplicate: true,
    }))
}

async fn find_dup_idem_pg(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    workspace_id: &str,
    mailbox_id: &str,
    idem: &str,
) -> Result<Option<IngestMessageResult>, MailError> {
    let row = sqlx::query(
        "SELECT m.id, m.rfc_message_id, m.thread_id, m.modseq,
                COALESCE(mf.folder_id, '') AS folder_id, COALESCE(mf.imap_uid, 0)::BIGINT AS imap_uid
         FROM mail_messages m
         LEFT JOIN mail_message_folders mf ON mf.message_id = m.id
         WHERE m.workspace_id = $1 AND m.mailbox_id = $2 AND m.idempotency_key = $3
         LIMIT 1",
    )
    .bind(workspace_id)
    .bind(mailbox_id)
    .bind(idem)
    .fetch_optional(&mut **tx)
    .await
    .map_err(db_err)?;

    Ok(row.map(|r| IngestMessageResult {
        message_id: r.get("id"),
        rfc_message_id: r.get("rfc_message_id"),
        thread_id: r.get("thread_id"),
        folder_id: r.get("folder_id"),
        imap_uid: r.get("imap_uid"),
        modseq: r.get("modseq"),
        duplicate: true,
    }))
}

async fn find_dup_rfc_sqlite(
    conn: &mut sqlx::SqliteConnection,
    workspace_id: &str,
    mailbox_id: &str,
    rfc_id: &str,
    folder_id: &str,
) -> Result<Option<IngestMessageResult>, MailError> {
    let row = sqlx::query(
        "SELECT m.id, m.rfc_message_id, m.thread_id, m.modseq,
                mf.folder_id AS folder_id, mf.imap_uid AS imap_uid
         FROM mail_messages m
         INNER JOIN mail_message_folders mf ON mf.message_id = m.id
         WHERE m.workspace_id = $1 AND m.mailbox_id = $2
           AND m.rfc_message_id = $3 AND mf.folder_id = $4
         LIMIT 1",
    )
    .bind(workspace_id)
    .bind(mailbox_id)
    .bind(rfc_id)
    .bind(folder_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;

    Ok(row.map(|r| IngestMessageResult {
        message_id: r.get("id"),
        rfc_message_id: r.get("rfc_message_id"),
        thread_id: r.get("thread_id"),
        folder_id: r.get("folder_id"),
        imap_uid: r.get("imap_uid"),
        modseq: r.get("modseq"),
        duplicate: true,
    }))
}

async fn find_dup_rfc_pg(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    workspace_id: &str,
    mailbox_id: &str,
    rfc_id: &str,
    folder_id: &str,
) -> Result<Option<IngestMessageResult>, MailError> {
    let row = sqlx::query(
        "SELECT m.id, m.rfc_message_id, m.thread_id, m.modseq,
                mf.folder_id AS folder_id, mf.imap_uid::BIGINT AS imap_uid
         FROM mail_messages m
         INNER JOIN mail_message_folders mf ON mf.message_id = m.id
         WHERE m.workspace_id = $1 AND m.mailbox_id = $2
           AND m.rfc_message_id = $3 AND mf.folder_id = $4
         LIMIT 1",
    )
    .bind(workspace_id)
    .bind(mailbox_id)
    .bind(rfc_id)
    .bind(folder_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(db_err)?;

    Ok(row.map(|r| IngestMessageResult {
        message_id: r.get("id"),
        rfc_message_id: r.get("rfc_message_id"),
        thread_id: r.get("thread_id"),
        folder_id: r.get("folder_id"),
        imap_uid: r.get("imap_uid"),
        modseq: r.get("modseq"),
        duplicate: true,
    }))
}

#[allow(clippy::too_many_arguments)]
async fn resolve_and_merge_thread_sqlite(
    conn: &mut sqlx::SqliteConnection,
    workspace_id: &str,
    mailbox_id: &str,
    rfc_id: &str,
    candidate_refs: &[String],
    raw_subject: &str,
    subject_norm: &str,
    received_at: i64,
) -> Result<(String, bool), MailError> {
    let mut matched_threads: Vec<String> = Vec::new();

    // 1. Messages whose rfc_message_id is in our In-Reply-To / References.
    for ref_id in candidate_refs {
        let tids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT thread_id FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND rfc_message_id = $3",
        )
        .bind(workspace_id)
        .bind(mailbox_id)
        .bind(ref_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for tid in tids {
            if !matched_threads.contains(&tid) {
                matched_threads.push(tid);
            }
        }
    }

    // 2. Out-of-order delivery: messages that already arrived referencing our `rfc_id` (or sharing refs).
    let like_self = format!("%\"{rfc_id}\"%");
    let reverse_rows = sqlx::query(
        "SELECT thread_id, in_reply_to_json, references_json FROM mail_messages
         WHERE workspace_id = $1 AND mailbox_id = $2
           AND (in_reply_to_json LIKE $3 OR references_json LIKE $3)",
    )
    .bind(workspace_id)
    .bind(mailbox_id)
    .bind(&like_self)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for row in reverse_rows {
        let irt: Vec<String> =
            serde_json::from_str(row.get("in_reply_to_json")).unwrap_or_default();
        let refs: Vec<String> =
            serde_json::from_str(row.get("references_json")).unwrap_or_default();
        if irt.iter().any(|x| x == rfc_id) || refs.iter().any(|x| x == rfc_id) {
            let tid: String = row.get("thread_id");
            if !matched_threads.contains(&tid) {
                matched_threads.push(tid);
            }
        }
    }

    if !matched_threads.is_empty() {
        let canonical = matched_threads[0].clone();
        for secondary in &matched_threads[1..] {
            sqlx::query(
                "UPDATE mail_messages SET thread_id = $1 WHERE workspace_id = $2 AND mailbox_id = $3 AND thread_id = $4",
            )
            .bind(&canonical)
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(secondary)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            sqlx::query("DELETE FROM mail_threads WHERE id = $1")
                .bind(secondary)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
        }
        return Ok((canonical, false));
    }

    // 3. 30-day reply/forward normalized subject fallback.
    if candidate_refs.is_empty()
        && is_reply_or_forward_subject(raw_subject)
        && !subject_norm.is_empty()
    {
        let cutoff = received_at - THREAD_SUBJECT_FALLBACK_WINDOW_MS;
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT id FROM mail_threads
             WHERE workspace_id = $1 AND mailbox_id = $2 AND subject_norm = $3 AND last_received_at >= $4
             ORDER BY last_received_at DESC LIMIT 1",
        )
        .bind(workspace_id)
        .bind(mailbox_id)
        .bind(subject_norm)
        .bind(cutoff)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if let Some(tid) = existing {
            return Ok((tid, false));
        }
    }

    // 4. Create new thread.
    let new_tid = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO mail_threads (id, workspace_id, mailbox_id, subject_norm, last_received_at, message_count)
         VALUES ($1, $2, $3, $4, $5, 1)",
    )
    .bind(&new_tid)
    .bind(workspace_id)
    .bind(mailbox_id)
    .bind(subject_norm)
    .bind(received_at)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok((new_tid, true))
}

#[allow(clippy::too_many_arguments)]
async fn resolve_and_merge_thread_pg(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    workspace_id: &str,
    mailbox_id: &str,
    rfc_id: &str,
    candidate_refs: &[String],
    raw_subject: &str,
    subject_norm: &str,
    received_at: i64,
) -> Result<(String, bool), MailError> {
    let mut matched_threads: Vec<String> = Vec::new();

    for ref_id in candidate_refs {
        let tids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT thread_id FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2 AND rfc_message_id = $3",
        )
        .bind(workspace_id)
        .bind(mailbox_id)
        .bind(ref_id)
        .fetch_all(&mut **tx)
        .await
        .map_err(db_err)?;
        for tid in tids {
            if !matched_threads.contains(&tid) {
                matched_threads.push(tid);
            }
        }
    }

    let like_self = format!("%\"{rfc_id}\"%");
    let reverse_rows = sqlx::query(
        "SELECT thread_id, in_reply_to_json, references_json FROM mail_messages
         WHERE workspace_id = $1 AND mailbox_id = $2
           AND (in_reply_to_json LIKE $3 OR references_json LIKE $3)",
    )
    .bind(workspace_id)
    .bind(mailbox_id)
    .bind(&like_self)
    .fetch_all(&mut **tx)
    .await
    .map_err(db_err)?;
    for row in reverse_rows {
        let irt: Vec<String> =
            serde_json::from_str(row.get("in_reply_to_json")).unwrap_or_default();
        let refs: Vec<String> =
            serde_json::from_str(row.get("references_json")).unwrap_or_default();
        if irt.iter().any(|x| x == rfc_id) || refs.iter().any(|x| x == rfc_id) {
            let tid: String = row.get("thread_id");
            if !matched_threads.contains(&tid) {
                matched_threads.push(tid);
            }
        }
    }

    if !matched_threads.is_empty() {
        let canonical = matched_threads[0].clone();
        for secondary in &matched_threads[1..] {
            sqlx::query(
                "UPDATE mail_messages SET thread_id = $1 WHERE workspace_id = $2 AND mailbox_id = $3 AND thread_id = $4",
            )
            .bind(&canonical)
            .bind(workspace_id)
            .bind(mailbox_id)
            .bind(secondary)
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
            sqlx::query("DELETE FROM mail_threads WHERE id = $1")
                .bind(secondary)
                .execute(&mut **tx)
                .await
                .map_err(db_err)?;
        }
        return Ok((canonical, false));
    }

    if candidate_refs.is_empty()
        && is_reply_or_forward_subject(raw_subject)
        && !subject_norm.is_empty()
    {
        let cutoff = received_at - THREAD_SUBJECT_FALLBACK_WINDOW_MS;
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT id FROM mail_threads
             WHERE workspace_id = $1 AND mailbox_id = $2 AND subject_norm = $3 AND last_received_at >= $4
             ORDER BY last_received_at DESC LIMIT 1",
        )
        .bind(workspace_id)
        .bind(mailbox_id)
        .bind(subject_norm)
        .bind(cutoff)
        .fetch_optional(&mut **tx)
        .await
        .map_err(db_err)?;
        if let Some(tid) = existing {
            return Ok((tid, false));
        }
    }

    let new_tid = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO mail_threads (id, workspace_id, mailbox_id, subject_norm, last_received_at, message_count)
         VALUES ($1, $2, $3, $4, $5, 1)",
    )
    .bind(&new_tid)
    .bind(workspace_id)
    .bind(mailbox_id)
    .bind(subject_norm)
    .bind(received_at)
    .execute(&mut **tx)
    .await
    .map_err(db_err)?;
    Ok((new_tid, true))
}

struct ExtractedMessageRow {
    id: String,
    thread_id: String,
    rfc_message_id: String,
    mailbox_id: String,
    in_reply_to_json: String,
    references_json: String,
    from_json: String,
    to_json: String,
    cc_json: String,
    bcc_json: String,
    reply_to_json: String,
    subject: String,
    preview: String,
    body_text: String,
    received_at: i64,
    sent_at: Option<i64>,
    sent_offset: Option<String>,
    languages_json: String,
    has_attachment: bool,
    is_seen: bool,
    is_flagged: bool,
    is_draft: bool,
    is_answered: bool,
    ai_generated: bool,
    raw_blob_key: String,
    raw_size: i64,
    modseq: i64,
}

fn extract_message_row_sqlite(row: &sqlx::sqlite::SqliteRow) -> ExtractedMessageRow {
    ExtractedMessageRow {
        id: row.get("id"),
        thread_id: row.get("thread_id"),
        rfc_message_id: row.get("rfc_message_id"),
        mailbox_id: row.get("mailbox_id"),
        in_reply_to_json: row.get("in_reply_to_json"),
        references_json: row.get("references_json"),
        from_json: row.get("from_json"),
        to_json: row.get("to_json"),
        cc_json: row.get("cc_json"),
        bcc_json: row.get("bcc_json"),
        reply_to_json: row.get("reply_to_json"),
        subject: row.get("subject"),
        preview: row.get("preview"),
        body_text: row.get("body_text"),
        received_at: row.get("received_at"),
        sent_at: row.get("sent_at"),
        sent_offset: row.get("sent_offset"),
        languages_json: row.get("languages_json"),
        has_attachment: row.get::<i64, _>("has_attachment") != 0,
        is_seen: row.get::<i64, _>("is_seen") != 0,
        is_flagged: row.get::<i64, _>("is_flagged") != 0,
        is_draft: row.get::<i64, _>("is_draft") != 0,
        is_answered: row.get::<i64, _>("is_answered") != 0,
        ai_generated: row.get::<i64, _>("ai_generated") != 0,
        raw_blob_key: row.get("raw_blob_key"),
        raw_size: row.get("raw_size"),
        modseq: row.get("modseq"),
    }
}

fn extract_message_row_pg(row: &sqlx::postgres::PgRow) -> ExtractedMessageRow {
    ExtractedMessageRow {
        id: row.get("id"),
        thread_id: row.get("thread_id"),
        rfc_message_id: row.get("rfc_message_id"),
        mailbox_id: row.get("mailbox_id"),
        in_reply_to_json: row.get("in_reply_to_json"),
        references_json: row.get("references_json"),
        from_json: row.get("from_json"),
        to_json: row.get("to_json"),
        cc_json: row.get("cc_json"),
        bcc_json: row.get("bcc_json"),
        reply_to_json: row.get("reply_to_json"),
        subject: row.get("subject"),
        preview: row.get("preview"),
        body_text: row.get("body_text"),
        received_at: row.get("received_at"),
        sent_at: row.get("sent_at"),
        sent_offset: row.get("sent_offset"),
        languages_json: row.get("languages_json"),
        has_attachment: row.get::<i64, _>("has_attachment") != 0,
        is_seen: row.get::<i64, _>("is_seen") != 0,
        is_flagged: row.get::<i64, _>("is_flagged") != 0,
        is_draft: row.get::<i64, _>("is_draft") != 0,
        is_answered: row.get::<i64, _>("is_answered") != 0,
        ai_generated: row.get::<i64, _>("ai_generated") != 0,
        raw_blob_key: row.get("raw_blob_key"),
        raw_size: row.get("raw_size"),
        modseq: row.get("modseq"),
    }
}

fn decode_summary_sqlite(row: &sqlx::sqlite::SqliteRow, labels: Vec<String>) -> MailSummary {
    let from_list: Vec<EmailAddress> =
        serde_json::from_str(row.get("from_json")).unwrap_or_default();
    let to_list: Vec<EmailAddress> = serde_json::from_str(row.get("to_json")).unwrap_or_default();
    let sent_at: Option<i64> = row.get("sent_at");
    let sent_offset: Option<String> = row.get("sent_offset");
    let sent = sent_at.map(|at| MailSentDate {
        at,
        offset: sent_offset,
    });
    let preview_raw: String = row.get("preview");
    MailSummary {
        id: row.get("id"),
        message_id: Some(row.get("rfc_message_id")),
        from: from_list
            .into_iter()
            .next()
            .map(|a| a.email)
            .unwrap_or_default(),
        to: to_list.into_iter().map(|a| a.email).collect(),
        subject: row.get("subject"),
        received_at: row.get("received_at"),
        sent,
        preview: extract_preview(&preview_raw, 240),
        unread: row.get::<i64, _>("is_seen") == 0,
        starred: row.get::<i64, _>("is_flagged") != 0,
        thread_id: Some(row.get("thread_id")),
        has_attachment: row.get::<i64, _>("has_attachment") != 0,
        labels,
    }
}

fn decode_summary_pg(row: &sqlx::postgres::PgRow, labels: Vec<String>) -> MailSummary {
    let from_list: Vec<EmailAddress> =
        serde_json::from_str(row.get("from_json")).unwrap_or_default();
    let to_list: Vec<EmailAddress> = serde_json::from_str(row.get("to_json")).unwrap_or_default();
    let sent_at: Option<i64> = row.get("sent_at");
    let sent_offset: Option<String> = row.get("sent_offset");
    let sent = sent_at.map(|at| MailSentDate {
        at,
        offset: sent_offset,
    });
    let preview_raw: String = row.get("preview");
    MailSummary {
        id: row.get("id"),
        message_id: Some(row.get("rfc_message_id")),
        from: from_list
            .into_iter()
            .next()
            .map(|a| a.email)
            .unwrap_or_default(),
        to: to_list.into_iter().map(|a| a.email).collect(),
        subject: row.get("subject"),
        received_at: row.get("received_at"),
        sent,
        preview: extract_preview(&preview_raw, 240),
        unread: row.get::<i64, _>("is_seen") == 0,
        starred: row.get::<i64, _>("is_flagged") != 0,
        thread_id: Some(row.get("thread_id")),
        has_attachment: row.get::<i64, _>("has_attachment") != 0,
        labels,
    }
}

fn parse_draft_addr_list(json_str: &str) -> Vec<EmailAddress> {
    if let Ok(strings) = serde_json::from_str::<Vec<String>>(json_str) {
        return strings
            .into_iter()
            .filter(|s| !s.trim().is_empty())
            .map(|email| EmailAddress { email, name: None })
            .collect();
    }
    serde_json::from_str::<Vec<EmailAddress>>(json_str).unwrap_or_default()
}
