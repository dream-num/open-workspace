//! Signature & vacation CAS, 7-day vacation dedup, durable outbox queue (`SKIP LOCKED` /
//! `BEGIN IMMEDIATE`), delivery events, and IMAP folder/UID helpers.

use super::{
    acquire_sqlite_immediate, begin_sqlite_write, db_err, decode_mailbox_meta,
    recompute_folder_counts_pg, recompute_folder_counts_sqlite, MailStore,
    VACATION_DEDUP_WINDOW_MS,
};
use crate::db::DbPool;
use open_workspace_mail_model::api::{
    DeliverySearchItem, DeliverySearchQuery, DeliverySearchResponse, SetSignatureRequest,
    SetVacationRequest, SignatureState, VacationState,
};
use open_workspace_mail_model::bus::{ModseqEvent, QueueWakeEvent};
use open_workspace_mail_model::{
    DeliveryStatus, ErrorCode, MailError, OutboxState, ReportedDelivery,
};
use sqlx::Row;
use std::collections::BTreeSet;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct EnqueueOutboundRequest {
    pub workspace_id: String,
    pub send_id: Option<String>,
    pub mailbox_id: Option<String>,
    pub rfc_message_id: String,
    pub env_id: String,
    pub mail_from: String,
    pub recipients: Vec<String>,
    pub raw_blob_key: String,
    pub next_retry_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxEntry {
    pub id: String,
    pub workspace_id: String,
    pub send_id: Option<String>,
    pub mailbox_id: Option<String>,
    pub rfc_message_id: String,
    pub env_id: String,
    pub mail_from: String,
    pub rcpt_to: String,
    pub rcpt_domain: String,
    pub raw_blob_key: String,
    pub state: OutboxState,
    pub attempt_count: i32,
    pub next_retry_at: i64,
    pub expires_at: i64,
    pub lease_owner: Option<String>,
    pub lease_until: Option<i64>,
    pub remote_host: Option<String>,
    pub last_smtp_code: Option<i32>,
    pub last_smtp_reply: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct RecordDeliveryEventInput {
    pub workspace_id: String,
    pub send_id: Option<String>,
    pub queue_id: Option<String>,
    pub rfc_message_id: String,
    pub recipient: String,
    pub status: DeliveryStatus,
    pub smtp_code: Option<i32>,
    pub smtp_reply: Option<String>,
    pub remote_host: Option<String>,
    pub attempt: i32,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImapMessageMeta {
    pub message_id: String,
    pub imap_uid: i64,
    pub is_seen: bool,
    pub is_flagged: bool,
    pub is_draft: bool,
    pub is_answered: bool,
    pub received_at: i64,
    pub raw_size: i64,
    pub raw_blob_key: String,
    pub modseq: i64,
    pub rfc_message_id: String,
    pub subject: String,
    pub from_json: String,
    pub to_json: String,
}

#[derive(Debug, Clone, Default)]
pub struct ImapSearchCriteria {
    pub seen: Option<bool>,
    pub flagged: Option<bool>,
    pub draft: Option<bool>,
    pub answered: Option<bool>,
    pub since_ms: Option<i64>,
    pub before_ms: Option<i64>,
    pub text: Option<String>,
    pub subject: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub min_uid: Option<i64>,
    pub max_uid: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlagOp {
    Set,
    Add,
    Remove,
}

pub struct ImapFlagUpdate<'a> {
    pub op: FlagOp,
    pub flags: &'a [String],
    pub unchanged_since: Option<u64>,
}

impl MailStore {
    // -------------------------------------------------------------------------
    // Signature & Vacation CAS + 7-day Dedup
    // -------------------------------------------------------------------------

    pub async fn get_signature(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
    ) -> Result<SignatureState, MailError> {
        let mbx = self
            .get_mailbox_by_id(workspace_id, mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))?;
        Ok(SignatureState {
            state: format!("v{}", mbx.version),
            text: mbx.text_signature,
        })
    }

    pub async fn set_signature(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        req: &SetSignatureRequest,
    ) -> Result<SignatureState, MailError> {
        if req.text.len() >= 2048 {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Signature must be under 2048 UTF-8 bytes.",
            ));
        }
        let current = self
            .get_mailbox_by_id(workspace_id, mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))?;
        if let Some(ref expected) = req.expected_state {
            let cur_state = format!("v{}", current.version);
            if expected != &cur_state {
                return Err(MailError::new(
                    ErrorCode::Conflict,
                    "Signature state conflict; reload before saving.",
                ));
            }
        }
        let now = Self::now_ms();
        let sql = "UPDATE mail_mailboxes
                   SET text_signature = $1, version = version + 1, modseq = modseq + 1, updated_at = $2
                   WHERE workspace_id = $3 AND id = $4 AND version = $5";
        let affected = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query(sql)
                .bind(&req.text)
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(current.version)
                .execute(pool)
                .await
                .map_err(db_err)?
                .rows_affected(),
            DbPool::Postgres(pool) => sqlx::query(sql)
                .bind(&req.text)
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(current.version as i32)
                .execute(pool)
                .await
                .map_err(db_err)?
                .rows_affected(),
        };
        if affected == 0 {
            return Err(MailError::new(
                ErrorCode::Conflict,
                "Signature changed concurrently.",
            ));
        }
        self.get_signature(workspace_id, mailbox_id).await
    }

    pub async fn get_vacation(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
    ) -> Result<VacationState, MailError> {
        let mbx = self
            .get_mailbox_by_id(workspace_id, mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))?;
        let meta = self.read_mailbox_meta(&mbx.id).await?;
        Ok(VacationState {
            enabled: meta.enabled,
            subject: meta.subject,
            text_body: meta.text_body,
            start_at: meta.start_at,
            end_at: meta.end_at,
            version: mbx.version,
        })
    }

    pub async fn set_vacation(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        req: &SetVacationRequest,
    ) -> Result<VacationState, MailError> {
        if req.subject.contains('\r')
            || req.subject.contains('\n')
            || req.subject.len() >= 512
            || req.text_body.len() >= 2048
        {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Vacation subject must be single-line < 512 bytes and body < 2048 bytes.",
            ));
        }
        if let (Some(s), Some(e)) = (req.start_at, req.end_at) {
            if s >= e {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "Vacation end_at must be later than start_at.",
                ));
            }
        }
        let now = Self::now_ms();
        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut conn = acquire_sqlite_immediate(pool).await?;
                let res: Result<(), MailError> = async {
                    let row = sqlx::query(
                        "SELECT version, vacation_json FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?
                    .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))?;
                    let version: i64 = row.get("version");
                    if let Some(expected) = req.expected_version {
                        if version != expected {
                            return Err(MailError::new(
                                ErrorCode::Conflict,
                                "Vacation settings version conflict.",
                            ));
                        }
                    }
                    let raw_meta: Option<String> = row.get("vacation_json");
                    let mut meta = decode_mailbox_meta(raw_meta.as_deref())?;
                    meta.enabled = req.enabled;
                    meta.subject = req.subject.clone();
                    meta.text_body = req.text_body.clone();
                    meta.start_at = req.start_at;
                    meta.end_at = req.end_at;
                    let json = serde_json::to_string(&meta).map_err(|e| {
                        MailError::new(ErrorCode::Internal, format!("JSON encode failed: {e}"))
                    })?;
                    let affected = sqlx::query(
                        "UPDATE mail_mailboxes
                         SET vacation_json = $1, version = version + 1, modseq = modseq + 1, updated_at = $2
                         WHERE workspace_id = $3 AND id = $4 AND version = $5",
                    )
                    .bind(&json)
                    .bind(now)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(version)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?
                    .rows_affected();
                    if affected == 0 {
                        return Err(MailError::new(
                            ErrorCode::Conflict,
                            "Vacation settings changed concurrently.",
                        ));
                    }
                    Ok(())
                }
                .await;

                match res {
                    Ok(()) => {
                        sqlx::query("COMMIT")
                            .execute(&mut *conn)
                            .await
                            .map_err(db_err)?;
                    }
                    Err(e) => {
                        let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                        return Err(e);
                    }
                }
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                let row = sqlx::query(
                    "SELECT version::BIGINT AS version, vacation_json FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(db_err)?;
                let Some(row) = row else {
                    tx.rollback().await.map_err(db_err)?;
                    return Err(MailError::new(ErrorCode::NotFound, "Mailbox not found."));
                };
                let version: i64 = row.get("version");
                if let Some(expected) = req.expected_version {
                    if version != expected {
                        tx.rollback().await.map_err(db_err)?;
                        return Err(MailError::new(
                            ErrorCode::Conflict,
                            "Vacation settings version conflict.",
                        ));
                    }
                }
                let raw_meta: Option<String> = row.get("vacation_json");
                let mut meta = decode_mailbox_meta(raw_meta.as_deref())?;
                meta.enabled = req.enabled;
                meta.subject = req.subject.clone();
                meta.text_body = req.text_body.clone();
                meta.start_at = req.start_at;
                meta.end_at = req.end_at;
                let json = serde_json::to_string(&meta).map_err(|e| {
                    MailError::new(ErrorCode::Internal, format!("JSON encode failed: {e}"))
                })?;
                let affected = sqlx::query(
                    "UPDATE mail_mailboxes
                     SET vacation_json = $1, version = version + 1, modseq = modseq + 1, updated_at = $2
                     WHERE workspace_id = $3 AND id = $4 AND version = $5",
                )
                .bind(&json)
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(version as i32)
                .execute(&mut *tx)
                .await
                .map_err(db_err)?
                .rows_affected();
                if affected == 0 {
                    tx.rollback().await.map_err(db_err)?;
                    return Err(MailError::new(
                        ErrorCode::Conflict,
                        "Vacation settings changed concurrently.",
                    ));
                }
                tx.commit().await.map_err(db_err)?;
            }
        }
        self.get_vacation(workspace_id, mailbox_id).await
    }

    pub async fn should_send_vacation_reply(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        sender: &str,
        now_ms: i64,
    ) -> Result<bool, MailError> {
        let mbx = self
            .get_mailbox_by_id(workspace_id, mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))?;
        let meta = self.read_mailbox_meta(&mbx.id).await?;
        if !meta.enabled {
            return Ok(false);
        }
        if let Some(start) = meta.start_at {
            if now_ms < start {
                return Ok(false);
            }
        }
        if let Some(end) = meta.end_at {
            if now_ms >= end {
                return Ok(false);
            }
        }
        let clean_sender = sender.trim().to_ascii_lowercase();
        if clean_sender.is_empty() || clean_sender == mbx.address {
            return Ok(false);
        }
        if let Some(&last_sent) = meta.sent_log.get(&clean_sender) {
            if now_ms.saturating_sub(last_sent) < VACATION_DEDUP_WINDOW_MS {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub async fn mark_vacation_reply_sent(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        sender: &str,
        now_ms: i64,
    ) -> Result<(), MailError> {
        let clean_sender = sender.trim().to_ascii_lowercase();
        if clean_sender.is_empty() {
            let _ = self
                .get_mailbox_by_id(workspace_id, mailbox_id)
                .await?
                .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))?;
            return Ok(());
        }
        self.update_mailbox_meta(workspace_id, mailbox_id, |meta| {
            meta.sent_log
                .retain(|_, ts| now_ms.saturating_sub(*ts) < VACATION_DEDUP_WINDOW_MS);
            meta.sent_log.insert(clean_sender.clone(), now_ms);
        })
        .await
    }

    // -------------------------------------------------------------------------
    // Durable Outbound Queue & Delivery Events
    // -------------------------------------------------------------------------

    pub async fn enqueue_outbound(
        &self,
        req: &EnqueueOutboundRequest,
    ) -> Result<Vec<OutboxEntry>, MailError> {
        if req.recipients.is_empty() {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Outbound enqueue requires at least one recipient.",
            ));
        }

        if let Some(ref sid) = req.send_id {
            let existing = self.fetch_outbox_by_send_id(&req.workspace_id, sid).await?;
            if !existing.is_empty() {
                return Ok(existing);
            }
        }

        let now = Self::now_ms();
        let mut created = Vec::with_capacity(req.recipients.len());
        let mut wake_events = Vec::with_capacity(req.recipients.len());

        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = begin_sqlite_write(pool).await?;
                if let Some(ref sid) = req.send_id {
                    let rows = sqlx::query(
                        "SELECT * FROM mail_outbox_queue WHERE workspace_id = $1 AND send_id = $2 ORDER BY created_at ASC",
                    )
                    .bind(&req.workspace_id)
                    .bind(sid)
                    .fetch_all(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if !rows.is_empty() {
                        let out = rows
                            .iter()
                            .map(decode_outbox_sqlite)
                            .collect::<Result<Vec<_>, _>>()?;
                        tx.commit().await.map_err(db_err)?;
                        return Ok(out);
                    }
                }

                for rcpt in &req.recipients {
                    let clean_rcpt = rcpt.trim().to_ascii_lowercase();
                    let rcpt_domain = clean_rcpt.split('@').nth(1).unwrap_or("").to_string();
                    let id = Uuid::new_v4().to_string();
                    sqlx::query(
                        "INSERT INTO mail_outbox_queue (
                           id, workspace_id, send_id, mailbox_id, rfc_message_id, env_id,
                           mail_from, rcpt_to, rcpt_domain, raw_blob_key, state,
                           attempt_count, next_retry_at, expires_at, created_at, updated_at
                         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', 0, $11, $12, $13, $14)",
                    )
                    .bind(&id)
                    .bind(&req.workspace_id)
                    .bind(&req.send_id)
                    .bind(&req.mailbox_id)
                    .bind(&req.rfc_message_id)
                    .bind(&req.env_id)
                    .bind(&req.mail_from)
                    .bind(&clean_rcpt)
                    .bind(&rcpt_domain)
                    .bind(&req.raw_blob_key)
                    .bind(req.next_retry_at)
                    .bind(req.expires_at)
                    .bind(now)
                    .bind(now)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;

                    wake_events.push(QueueWakeEvent {
                        workspace_id: req.workspace_id.clone(),
                        queue_id: id.clone(),
                        rcpt_domain: rcpt_domain.clone(),
                    });
                    created.push(OutboxEntry {
                        id,
                        workspace_id: req.workspace_id.clone(),
                        send_id: req.send_id.clone(),
                        mailbox_id: req.mailbox_id.clone(),
                        rfc_message_id: req.rfc_message_id.clone(),
                        env_id: req.env_id.clone(),
                        mail_from: req.mail_from.clone(),
                        rcpt_to: clean_rcpt,
                        rcpt_domain,
                        raw_blob_key: req.raw_blob_key.clone(),
                        state: OutboxState::Queued,
                        attempt_count: 0,
                        next_retry_at: req.next_retry_at,
                        expires_at: req.expires_at,
                        lease_owner: None,
                        lease_until: None,
                        remote_host: None,
                        last_smtp_code: None,
                        last_smtp_reply: None,
                        created_at: now,
                        updated_at: now,
                    });
                }
                tx.commit().await.map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                if let Some(ref sid) = req.send_id {
                    let rows = sqlx::query(
                        "SELECT id, workspace_id, send_id, mailbox_id, rfc_message_id, env_id, mail_from, rcpt_to, rcpt_domain, raw_blob_key, state, attempt_count::BIGINT AS attempt_count, next_retry_at, expires_at, lease_owner, lease_until, remote_host, last_smtp_code::BIGINT AS last_smtp_code, last_smtp_reply, created_at, updated_at
                         FROM mail_outbox_queue WHERE workspace_id = $1 AND send_id = $2 ORDER BY created_at ASC",
                    )
                    .bind(&req.workspace_id)
                    .bind(sid)
                    .fetch_all(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    if !rows.is_empty() {
                        let out = rows
                            .iter()
                            .map(decode_outbox_pg)
                            .collect::<Result<Vec<_>, _>>()?;
                        tx.commit().await.map_err(db_err)?;
                        return Ok(out);
                    }
                }

                for rcpt in &req.recipients {
                    let clean_rcpt = rcpt.trim().to_ascii_lowercase();
                    let rcpt_domain = clean_rcpt.split('@').nth(1).unwrap_or("").to_string();
                    let id = Uuid::new_v4().to_string();
                    sqlx::query(
                        "INSERT INTO mail_outbox_queue (
                           id, workspace_id, send_id, mailbox_id, rfc_message_id, env_id,
                           mail_from, rcpt_to, rcpt_domain, raw_blob_key, state,
                           attempt_count, next_retry_at, expires_at, created_at, updated_at
                         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', 0, $11, $12, $13, $14)",
                    )
                    .bind(&id)
                    .bind(&req.workspace_id)
                    .bind(&req.send_id)
                    .bind(&req.mailbox_id)
                    .bind(&req.rfc_message_id)
                    .bind(&req.env_id)
                    .bind(&req.mail_from)
                    .bind(&clean_rcpt)
                    .bind(&rcpt_domain)
                    .bind(&req.raw_blob_key)
                    .bind(req.next_retry_at)
                    .bind(req.expires_at)
                    .bind(now)
                    .bind(now)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;

                    wake_events.push(QueueWakeEvent {
                        workspace_id: req.workspace_id.clone(),
                        queue_id: id.clone(),
                        rcpt_domain: rcpt_domain.clone(),
                    });
                    created.push(OutboxEntry {
                        id,
                        workspace_id: req.workspace_id.clone(),
                        send_id: req.send_id.clone(),
                        mailbox_id: req.mailbox_id.clone(),
                        rfc_message_id: req.rfc_message_id.clone(),
                        env_id: req.env_id.clone(),
                        mail_from: req.mail_from.clone(),
                        rcpt_to: clean_rcpt,
                        rcpt_domain,
                        raw_blob_key: req.raw_blob_key.clone(),
                        state: OutboxState::Queued,
                        attempt_count: 0,
                        next_retry_at: req.next_retry_at,
                        expires_at: req.expires_at,
                        lease_owner: None,
                        lease_until: None,
                        remote_host: None,
                        last_smtp_code: None,
                        last_smtp_reply: None,
                        created_at: now,
                        updated_at: now,
                    });
                }
                tx.commit().await.map_err(db_err)?;
            }
        }

        for ev in &wake_events {
            let _ = self.events.publish_queue_wake(ev).await;
        }
        Ok(created)
    }

    async fn fetch_outbox_by_send_id(
        &self,
        workspace_id: &str,
        send_id: &str,
    ) -> Result<Vec<OutboxEntry>, MailError> {
        match &self.db {
            DbPool::Sqlite(pool) => {
                let rows = sqlx::query(
                    "SELECT * FROM mail_outbox_queue WHERE workspace_id = $1 AND send_id = $2 ORDER BY created_at ASC",
                )
                .bind(workspace_id)
                .bind(send_id)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;
                rows.iter().map(decode_outbox_sqlite).collect()
            }
            DbPool::Postgres(pool) => {
                let rows = sqlx::query(
                    "SELECT id, workspace_id, send_id, mailbox_id, rfc_message_id, env_id, mail_from, rcpt_to, rcpt_domain, raw_blob_key, state, attempt_count::BIGINT AS attempt_count, next_retry_at, expires_at, lease_owner, lease_until, remote_host, last_smtp_code::BIGINT AS last_smtp_code, last_smtp_reply, created_at, updated_at
                     FROM mail_outbox_queue WHERE workspace_id = $1 AND send_id = $2 ORDER BY created_at ASC",
                )
                .bind(workspace_id)
                .bind(send_id)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;
                rows.iter().map(decode_outbox_pg).collect()
            }
        }
    }

    /// Atomically claims a batch of due or lease-expired outbox items.
    /// Uses `FOR UPDATE SKIP LOCKED` on PostgreSQL and `BEGIN IMMEDIATE` on SQLite.
    pub async fn claim_outbox_batch(
        &self,
        lease_owner: &str,
        now_ms: i64,
        lease_ms: i64,
        limit: u32,
    ) -> Result<Vec<OutboxEntry>, MailError> {
        let lease_until = now_ms + lease_ms;
        let limit_i64 = (limit.clamp(1, 500)) as i64;

        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut conn = pool.acquire().await.map_err(db_err)?;
                sqlx::query("BEGIN IMMEDIATE")
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;

                let res: Result<Vec<OutboxEntry>, MailError> = async {
                    let ids: Vec<String> = sqlx::query_scalar(
                        "SELECT id FROM mail_outbox_queue
                         WHERE (state IN ('queued', 'retrying') AND next_retry_at <= $1)
                            OR (state = 'sending' AND lease_until IS NOT NULL AND lease_until <= $1)
                         ORDER BY next_retry_at ASC
                         LIMIT $2",
                    )
                    .bind(now_ms)
                    .bind(limit_i64)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(db_err)?;

                    let mut claimed = Vec::with_capacity(ids.len());
                    for id in ids {
                        let row = sqlx::query(
                            "UPDATE mail_outbox_queue
                             SET state = 'sending', lease_owner = $1, lease_until = $2, updated_at = $3
                             WHERE id = $4
                             RETURNING *",
                        )
                        .bind(lease_owner)
                        .bind(lease_until)
                        .bind(now_ms)
                        .bind(&id)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_err)?;
                        if let Some(r) = row {
                            claimed.push(decode_outbox_sqlite(&r)?);
                        }
                    }
                    Ok(claimed)
                }
                .await;

                match res {
                    Ok(items) => {
                        sqlx::query("COMMIT")
                            .execute(&mut *conn)
                            .await
                            .map_err(db_err)?;
                        Ok(items)
                    }
                    Err(e) => {
                        let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                        Err(e)
                    }
                }
            }
            DbPool::Postgres(pool) => {
                let rows = sqlx::query(
                    "WITH due AS (
                       SELECT id FROM mail_outbox_queue
                       WHERE (state IN ('queued', 'retrying') AND next_retry_at <= $1)
                          OR (state = 'sending' AND lease_until IS NOT NULL AND lease_until <= $1)
                       ORDER BY next_retry_at ASC
                       LIMIT $2
                       FOR UPDATE SKIP LOCKED
                     )
                     UPDATE mail_outbox_queue q
                     SET state = 'sending', lease_owner = $3, lease_until = $4, updated_at = $1
                     FROM due
                     WHERE q.id = due.id
                     RETURNING q.id, q.workspace_id, q.send_id, q.mailbox_id, q.rfc_message_id, q.env_id,
                               q.mail_from, q.rcpt_to, q.rcpt_domain, q.raw_blob_key, q.state,
                               q.attempt_count::BIGINT AS attempt_count, q.next_retry_at, q.expires_at,
                               q.lease_owner, q.lease_until, q.remote_host,
                               q.last_smtp_code::BIGINT AS last_smtp_code, q.last_smtp_reply, q.created_at, q.updated_at",
                )
                .bind(now_ms)
                .bind(limit_i64)
                .bind(lease_owner)
                .bind(lease_until)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;
                rows.iter().map(decode_outbox_pg).collect()
            }
        }
    }

    pub async fn mark_outbox_delivered(
        &self,
        queue_id: &str,
        remote_host: &str,
        smtp_code: i32,
        smtp_reply: &str,
        now_ms: i64,
    ) -> Result<(), MailError> {
        let sql = "UPDATE mail_outbox_queue
                   SET state = 'accepted', attempt_count = attempt_count + 1,
                       lease_owner = NULL, lease_until = NULL,
                       remote_host = $1, last_smtp_code = $2, last_smtp_reply = $3, updated_at = $4
                   WHERE id = $5";
        match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query(sql)
                    .bind(remote_host)
                    .bind(smtp_code as i64)
                    .bind(smtp_reply)
                    .bind(now_ms)
                    .bind(queue_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                sqlx::query(sql)
                    .bind(remote_host)
                    .bind(smtp_code)
                    .bind(smtp_reply)
                    .bind(now_ms)
                    .bind(queue_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn reschedule_outbox(
        &self,
        queue_id: &str,
        attempt_count: i32,
        next_retry_at: i64,
        remote_host: Option<&str>,
        smtp_code: Option<i32>,
        smtp_reply: &str,
        now_ms: i64,
    ) -> Result<(), MailError> {
        let sql = "UPDATE mail_outbox_queue
                   SET state = 'retrying', attempt_count = $1, next_retry_at = $2,
                       lease_owner = NULL, lease_until = NULL,
                       remote_host = $3, last_smtp_code = $4, last_smtp_reply = $5, updated_at = $6
                   WHERE id = $7";
        match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query(sql)
                    .bind(attempt_count as i64)
                    .bind(next_retry_at)
                    .bind(remote_host)
                    .bind(smtp_code.map(|c| c as i64))
                    .bind(smtp_reply)
                    .bind(now_ms)
                    .bind(queue_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                sqlx::query(sql)
                    .bind(attempt_count)
                    .bind(next_retry_at)
                    .bind(remote_host)
                    .bind(smtp_code)
                    .bind(smtp_reply)
                    .bind(now_ms)
                    .bind(queue_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
        }
        Ok(())
    }

    pub async fn fail_outbox_permanent(
        &self,
        queue_id: &str,
        expired: bool,
        remote_host: Option<&str>,
        smtp_code: Option<i32>,
        smtp_reply: &str,
        now_ms: i64,
    ) -> Result<(), MailError> {
        let state = if expired { "expired" } else { "bounced" };
        let sql = "UPDATE mail_outbox_queue
                   SET state = $1, attempt_count = attempt_count + 1,
                       lease_owner = NULL, lease_until = NULL,
                       remote_host = $2, last_smtp_code = $3, last_smtp_reply = $4, updated_at = $5
                   WHERE id = $6";
        match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query(sql)
                    .bind(state)
                    .bind(remote_host)
                    .bind(smtp_code.map(|c| c as i64))
                    .bind(smtp_reply)
                    .bind(now_ms)
                    .bind(queue_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                sqlx::query(sql)
                    .bind(state)
                    .bind(remote_host)
                    .bind(smtp_code)
                    .bind(smtp_reply)
                    .bind(now_ms)
                    .bind(queue_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
        }
        Ok(())
    }

    pub async fn find_outbox_by_env_and_rcpt(
        &self,
        env_id: &str,
        rcpt_to: &str,
    ) -> Result<Option<OutboxEntry>, MailError> {
        let clean_rcpt = rcpt_to.trim().to_ascii_lowercase();
        match &self.db {
            DbPool::Sqlite(pool) => {
                let row = sqlx::query(
                    "SELECT * FROM mail_outbox_queue WHERE env_id = $1 AND rcpt_to = $2 ORDER BY created_at DESC LIMIT 1",
                )
                .bind(env_id)
                .bind(&clean_rcpt)
                .fetch_optional(pool)
                .await
                .map_err(db_err)?;
                row.as_ref().map(decode_outbox_sqlite).transpose()
            }
            DbPool::Postgres(pool) => {
                let row = sqlx::query(
                    "SELECT id, workspace_id, send_id, mailbox_id, rfc_message_id, env_id, mail_from, rcpt_to, rcpt_domain, raw_blob_key, state, attempt_count::BIGINT AS attempt_count, next_retry_at, expires_at, lease_owner, lease_until, remote_host, last_smtp_code::BIGINT AS last_smtp_code, last_smtp_reply, created_at, updated_at
                     FROM mail_outbox_queue WHERE env_id = $1 AND rcpt_to = $2 ORDER BY created_at DESC LIMIT 1",
                )
                .bind(env_id)
                .bind(&clean_rcpt)
                .fetch_optional(pool)
                .await
                .map_err(db_err)?;
                row.as_ref().map(decode_outbox_pg).transpose()
            }
        }
    }

    pub async fn record_delivery_event(
        &self,
        event: &RecordDeliveryEventInput,
    ) -> Result<(), MailError> {
        let id = Uuid::new_v4().to_string();
        let status_str = delivery_status_to_str(event.status);
        let sql = "INSERT INTO mail_delivery_events (
                     id, workspace_id, send_id, queue_id, rfc_message_id, recipient, status,
                     smtp_code, smtp_reply, remote_host, attempt, created_at
                   ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)";
        match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query(sql)
                    .bind(&id)
                    .bind(&event.workspace_id)
                    .bind(&event.send_id)
                    .bind(&event.queue_id)
                    .bind(&event.rfc_message_id)
                    .bind(event.recipient.trim().to_ascii_lowercase())
                    .bind(status_str)
                    .bind(event.smtp_code.map(|c| c as i64))
                    .bind(&event.smtp_reply)
                    .bind(&event.remote_host)
                    .bind(event.attempt as i64)
                    .bind(event.created_at)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                sqlx::query(sql)
                    .bind(&id)
                    .bind(&event.workspace_id)
                    .bind(&event.send_id)
                    .bind(&event.queue_id)
                    .bind(&event.rfc_message_id)
                    .bind(event.recipient.trim().to_ascii_lowercase())
                    .bind(status_str)
                    .bind(event.smtp_code)
                    .bind(&event.smtp_reply)
                    .bind(&event.remote_host)
                    .bind(event.attempt)
                    .bind(event.created_at)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
        }
        Ok(())
    }

    pub async fn search_delivery(
        &self,
        query: &DeliverySearchQuery,
    ) -> Result<DeliverySearchResponse, MailError> {
        let limit = query.limit.unwrap_or(50).clamp(1, 200) as i64;
        let offset: i64 = query
            .cursor
            .as_deref()
            .and_then(|c| c.parse::<i64>().ok())
            .unwrap_or(0)
            .max(0);
        let sender = query
            .sender
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase());
        let recipient = query
            .recipient
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase());

        let entries: Vec<OutboxEntry> = match &self.db {
            DbPool::Sqlite(pool) => {
                let rows = sqlx::query(
                    "SELECT * FROM mail_outbox_queue
                     WHERE workspace_id = $1
                       AND ($2 IS NULL OR mail_from = $2)
                       AND ($3 IS NULL OR rcpt_to = $3)
                       AND ($4 IS NULL OR rfc_message_id = $4)
                       AND ($5 IS NULL OR send_id = $5)
                       AND ($6 IS NULL OR created_at >= $6)
                       AND ($7 IS NULL OR created_at < $7)
                     ORDER BY created_at DESC, id DESC
                     LIMIT $8 OFFSET $9",
                )
                .bind(&query.workspace_id)
                .bind(&sender)
                .bind(&recipient)
                .bind(&query.message_id)
                .bind(&query.send_id)
                .bind(query.after)
                .bind(query.before)
                .bind(limit)
                .bind(offset)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;
                rows.iter()
                    .map(decode_outbox_sqlite)
                    .collect::<Result<Vec<_>, _>>()?
            }
            DbPool::Postgres(pool) => {
                let rows = sqlx::query(
                    "SELECT id, workspace_id, send_id, mailbox_id, rfc_message_id, env_id, mail_from, rcpt_to, rcpt_domain, raw_blob_key, state, attempt_count::BIGINT AS attempt_count, next_retry_at, expires_at, lease_owner, lease_until, remote_host, last_smtp_code::BIGINT AS last_smtp_code, last_smtp_reply, created_at, updated_at
                     FROM mail_outbox_queue
                     WHERE workspace_id = $1
                       AND ($2::TEXT IS NULL OR mail_from = $2)
                       AND ($3::TEXT IS NULL OR rcpt_to = $3)
                       AND ($4::TEXT IS NULL OR rfc_message_id = $4)
                       AND ($5::TEXT IS NULL OR send_id = $5)
                       AND ($6::BIGINT IS NULL OR created_at >= $6)
                       AND ($7::BIGINT IS NULL OR created_at < $7)
                     ORDER BY created_at DESC, id DESC
                     LIMIT $8 OFFSET $9",
                )
                .bind(&query.workspace_id)
                .bind(&sender)
                .bind(&recipient)
                .bind(&query.message_id)
                .bind(&query.send_id)
                .bind(query.after)
                .bind(query.before)
                .bind(limit)
                .bind(offset)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;
                rows.iter()
                    .map(decode_outbox_pg)
                    .collect::<Result<Vec<_>, _>>()?
            }
        };

        let mut items = Vec::with_capacity(entries.len());
        for entry in &entries {
            let status = match entry.state {
                OutboxState::Queued => DeliveryStatus::Queued,
                // A worker has claimed the first attempt but has no SMTP outcome yet.
                OutboxState::Sending if entry.attempt_count == 0 => DeliveryStatus::Queued,
                OutboxState::Sending | OutboxState::Retrying => DeliveryStatus::Retrying,
                OutboxState::Accepted => DeliveryStatus::Accepted,
                OutboxState::Bounced | OutboxState::Expired => DeliveryStatus::Bounced,
            };
            let next_at = if matches!(entry.state, OutboxState::Queued | OutboxState::Retrying) {
                Some(entry.next_retry_at)
            } else {
                None
            };
            items.push(DeliverySearchItem {
                send_id: entry.send_id.clone().unwrap_or_else(|| entry.id.clone()),
                queue_id: entry.id.clone(),
                message_id: entry.rfc_message_id.clone(),
                sender: entry.mail_from.clone(),
                recipients: vec![ReportedDelivery {
                    recipient: entry.rcpt_to.clone(),
                    status,
                    reason: entry.last_smtp_reply.clone(),
                    tries: Some(entry.attempt_count.max(0) as u32),
                    next_at,
                    queue: Some(entry.id.clone()),
                    host: entry.remote_host.clone(),
                }],
                state: entry.state,
                created_at: entry.created_at,
                updated_at: entry.updated_at,
            });
        }

        let next_cursor = if (entries.len() as i64) == limit {
            Some((offset + limit).to_string())
        } else {
            None
        };
        Ok(DeliverySearchResponse { items, next_cursor })
    }

    // -------------------------------------------------------------------------
    // IMAP4rev1 Helpers
    // -------------------------------------------------------------------------

    /// Membership and flag changes advance the mailbox clock. Deleting a
    /// label can also move mail into Archive, advancing only its next UID.
    pub async fn imap_folder_version(
        &self,
        mailbox_id: &str,
        folder_id: &str,
    ) -> Result<Option<(i64, i64)>, MailError> {
        let sql = "SELECT m.modseq, CAST(f.next_uid AS BIGINT)
                   FROM mail_mailboxes m JOIN mail_folders f ON f.mailbox_id = m.id
                   WHERE m.id = $1 AND f.id = $2";
        match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_as(sql)
                .bind(mailbox_id)
                .bind(folder_id)
                .fetch_optional(pool)
                .await
                .map_err(db_err),
            DbPool::Postgres(pool) => sqlx::query_as(sql)
                .bind(mailbox_id)
                .bind(folder_id)
                .fetch_optional(pool)
                .await
                .map_err(db_err),
        }
    }

    pub async fn imap_fetch_uids(
        &self,
        mailbox_id: &str,
        folder_id: &str,
        uid_range: Option<(i64, i64)>,
    ) -> Result<Vec<ImapMessageMeta>, MailError> {
        let (min_uid, max_uid) = uid_range.unwrap_or((1, i64::MAX));
        match &self.db {
            DbPool::Sqlite(pool) => {
                let rows = sqlx::query(
                    "SELECT mf.message_id, mf.imap_uid, m.is_seen, m.is_flagged, m.is_draft, m.is_answered,
                            m.received_at, m.raw_size, m.raw_blob_key, m.modseq, m.rfc_message_id, m.subject, m.from_json, m.to_json
                     FROM mail_message_folders mf
                     JOIN mail_messages m ON m.id = mf.message_id
                     WHERE mf.mailbox_id = $1 AND mf.folder_id = $2
                       AND mf.imap_uid >= $3 AND mf.imap_uid <= $4
                     ORDER BY mf.imap_uid ASC",
                )
                .bind(mailbox_id)
                .bind(folder_id)
                .bind(min_uid)
                .bind(max_uid)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;
                Ok(rows.iter().map(decode_imap_meta_sqlite).collect())
            }
            DbPool::Postgres(pool) => {
                let rows = sqlx::query(
                    "SELECT mf.message_id, mf.imap_uid::BIGINT AS imap_uid,
                            m.is_seen::BIGINT AS is_seen, m.is_flagged::BIGINT AS is_flagged,
                            m.is_draft::BIGINT AS is_draft, m.is_answered::BIGINT AS is_answered,
                            m.received_at, m.raw_size, m.raw_blob_key, m.modseq, m.rfc_message_id, m.subject, m.from_json, m.to_json
                     FROM mail_message_folders mf
                     JOIN mail_messages m ON m.id = mf.message_id
                     WHERE mf.mailbox_id = $1 AND mf.folder_id = $2
                       AND mf.imap_uid >= $3 AND mf.imap_uid <= $4
                     ORDER BY mf.imap_uid ASC",
                )
                .bind(mailbox_id)
                .bind(folder_id)
                .bind(min_uid as i32)
                .bind(max_uid.min(i32::MAX as i64) as i32)
                .fetch_all(pool)
                .await
                .map_err(db_err)?;
                Ok(rows.iter().map(decode_imap_meta_pg).collect())
            }
        }
    }

    pub async fn imap_uid_search(
        &self,
        mailbox_id: &str,
        folder_id: &str,
        criteria: &ImapSearchCriteria,
    ) -> Result<Vec<i64>, MailError> {
        let range = match (criteria.min_uid, criteria.max_uid) {
            (Some(a), Some(b)) => Some((a, b)),
            (Some(a), None) => Some((a, i64::MAX)),
            (None, Some(b)) => Some((1, b)),
            (None, None) => None,
        };
        let all = self.imap_fetch_uids(mailbox_id, folder_id, range).await?;
        let mut uids = Vec::new();
        for m in all {
            if let Some(seen) = criteria.seen {
                if m.is_seen != seen {
                    continue;
                }
            }
            if let Some(flagged) = criteria.flagged {
                if m.is_flagged != flagged {
                    continue;
                }
            }
            if let Some(draft) = criteria.draft {
                if m.is_draft != draft {
                    continue;
                }
            }
            if let Some(answered) = criteria.answered {
                if m.is_answered != answered {
                    continue;
                }
            }
            if let Some(since) = criteria.since_ms {
                if m.received_at < since {
                    continue;
                }
            }
            if let Some(before) = criteria.before_ms {
                if m.received_at >= before {
                    continue;
                }
            }
            if let Some(ref subj) = criteria.subject {
                if !m
                    .subject
                    .to_ascii_lowercase()
                    .contains(&subj.to_ascii_lowercase())
                {
                    continue;
                }
            }
            if let Some(ref from) = criteria.from {
                if !m
                    .from_json
                    .to_ascii_lowercase()
                    .contains(&from.to_ascii_lowercase())
                {
                    continue;
                }
            }
            if let Some(ref to) = criteria.to {
                if !m
                    .to_json
                    .to_ascii_lowercase()
                    .contains(&to.to_ascii_lowercase())
                {
                    continue;
                }
            }
            if let Some(ref text) = criteria.text {
                let needle = text.to_ascii_lowercase();
                if !m.subject.to_ascii_lowercase().contains(&needle)
                    && !m.from_json.to_ascii_lowercase().contains(&needle)
                    && !m.to_json.to_ascii_lowercase().contains(&needle)
                {
                    continue;
                }
            }
            uids.push(m.imap_uid);
        }
        Ok(uids)
    }

    pub async fn imap_store_flags(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        folder_id: &str,
        uids: &[i64],
        op: FlagOp,
        flags: &[String],
    ) -> Result<i64, MailError> {
        self.imap_update_flags(
            workspace_id,
            mailbox_id,
            folder_id,
            uids,
            ImapFlagUpdate {
                op,
                flags,
                unchanged_since: None,
            },
        )
        .await
        .map(|(modseq, _)| modseq)
    }

    /// Return the mailbox clock and UIDs rejected by UNCHANGEDSINCE. Check
    /// each version after locking the mailbox in the same transaction as STORE.
    pub async fn imap_update_flags(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        folder_id: &str,
        uids: &[i64],
        update: ImapFlagUpdate<'_>,
    ) -> Result<(i64, BTreeSet<i64>), MailError> {
        let ImapFlagUpdate {
            op,
            flags,
            unchanged_since,
        } = update;
        let mut conflicts = BTreeSet::new();
        // Flags live on the message. Every folder sharing a changed message
        // needs the new counts and the post-commit notification.
        const MEMBERSHIPS: &str = "SELECT folder_id FROM mail_message_folders
            WHERE workspace_id = $1 AND mailbox_id = $2 AND message_id = $3";
        let mut touched = BTreeSet::new();
        if uids.is_empty() {
            return Ok((
                self.current_modseq(workspace_id, mailbox_id).await?,
                conflicts,
            ));
        }
        let has_flag = |target: &str| flags.iter().any(|f| f.trim().eq_ignore_ascii_case(target));
        let f_seen = has_flag("\\Seen");
        let f_flagged = has_flag("\\Flagged");
        let f_draft = has_flag("\\Draft");
        let f_answered = has_flag("\\Answered");

        let now = Self::now_ms();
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

                for &uid in uids {
                    let row = sqlx::query(
                        "SELECT m.id, m.modseq, m.is_seen, m.is_flagged, m.is_draft, m.is_answered
                         FROM mail_message_folders mf JOIN mail_messages m ON m.id = mf.message_id
                         WHERE mf.mailbox_id = $1 AND mf.folder_id = $2 AND mf.imap_uid = $3",
                    )
                    .bind(mailbox_id)
                    .bind(folder_id)
                    .bind(uid)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    let Some(r) = row else { continue };
                    if unchanged_since.is_some_and(|limit| r.get::<i64, _>("modseq") as u64 > limit)
                    {
                        conflicts.insert(uid);
                        continue;
                    }
                    let mid: String = r.get("id");
                    let cur_seen = r.get::<i64, _>("is_seen") != 0;
                    let cur_flagged = r.get::<i64, _>("is_flagged") != 0;
                    let cur_draft = r.get::<i64, _>("is_draft") != 0;
                    let cur_answered = r.get::<i64, _>("is_answered") != 0;

                    let (n_seen, n_flagged, n_draft, n_answered) = apply_flag_op(
                        op,
                        (cur_seen, cur_flagged, cur_draft, cur_answered),
                        (f_seen, f_flagged, f_draft, f_answered),
                    );
                    sqlx::query(
                        "UPDATE mail_messages SET is_seen = $1, is_flagged = $2, is_draft = $3, is_answered = $4, modseq = $5 WHERE id = $6",
                    )
                    .bind(if n_seen { 1i64 } else { 0 })
                    .bind(if n_flagged { 1i64 } else { 0 })
                    .bind(if n_draft { 1i64 } else { 0 })
                    .bind(if n_answered { 1i64 } else { 0 })
                    .bind(modseq)
                    .bind(&mid)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    let folders: Vec<String> = sqlx::query_scalar(MEMBERSHIPS)
                        .bind(workspace_id)
                        .bind(mailbox_id)
                        .bind(&mid)
                        .fetch_all(&mut *tx)
                        .await
                        .map_err(db_err)?;
                    touched.extend(folders);
                }
                if conflicts.len() == uids.len() {
                    tx.rollback().await.map_err(db_err)?;
                    return Ok((modseq - 1, conflicts));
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

                for &uid in uids {
                    let row = sqlx::query(
                        "SELECT m.id, m.modseq, m.is_seen::BIGINT AS is_seen, m.is_flagged::BIGINT AS is_flagged,
                                m.is_draft::BIGINT AS is_draft, m.is_answered::BIGINT AS is_answered
                         FROM mail_message_folders mf JOIN mail_messages m ON m.id = mf.message_id
                         WHERE mf.mailbox_id = $1 AND mf.folder_id = $2 AND mf.imap_uid = $3",
                    )
                    .bind(mailbox_id)
                    .bind(folder_id)
                    .bind(uid as i32)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    let Some(r) = row else { continue };
                    if unchanged_since.is_some_and(|limit| r.get::<i64, _>("modseq") as u64 > limit)
                    {
                        conflicts.insert(uid);
                        continue;
                    }
                    let mid: String = r.get("id");
                    let cur_seen = r.get::<i64, _>("is_seen") != 0;
                    let cur_flagged = r.get::<i64, _>("is_flagged") != 0;
                    let cur_draft = r.get::<i64, _>("is_draft") != 0;
                    let cur_answered = r.get::<i64, _>("is_answered") != 0;

                    let (n_seen, n_flagged, n_draft, n_answered) = apply_flag_op(
                        op,
                        (cur_seen, cur_flagged, cur_draft, cur_answered),
                        (f_seen, f_flagged, f_draft, f_answered),
                    );
                    sqlx::query(
                        "UPDATE mail_messages SET is_seen = $1, is_flagged = $2, is_draft = $3, is_answered = $4, modseq = $5 WHERE id = $6",
                    )
                    .bind(if n_seen { 1i32 } else { 0 })
                    .bind(if n_flagged { 1i32 } else { 0 })
                    .bind(if n_draft { 1i32 } else { 0 })
                    .bind(if n_answered { 1i32 } else { 0 })
                    .bind(modseq)
                    .bind(&mid)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    let folders: Vec<String> = sqlx::query_scalar(MEMBERSHIPS)
                        .bind(workspace_id)
                        .bind(mailbox_id)
                        .bind(&mid)
                        .fetch_all(&mut *tx)
                        .await
                        .map_err(db_err)?;
                    touched.extend(folders);
                }
                if conflicts.len() == uids.len() {
                    tx.rollback().await.map_err(db_err)?;
                    return Ok((modseq - 1, conflicts));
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
        Ok((modseq, conflicts))
    }

    pub async fn imap_copy_uids(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        src_folder_id: &str,
        dst_folder_id: &str,
        uids: &[i64],
    ) -> Result<Vec<(i64, i64)>, MailError> {
        self.imap_transfer_uids(
            workspace_id,
            mailbox_id,
            src_folder_id,
            dst_folder_id,
            uids,
            false,
        )
        .await
    }

    pub async fn imap_move_uids(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        src_folder_id: &str,
        dst_folder_id: &str,
        uids: &[i64],
    ) -> Result<Vec<(i64, i64)>, MailError> {
        self.imap_transfer_uids(
            workspace_id,
            mailbox_id,
            src_folder_id,
            dst_folder_id,
            uids,
            src_folder_id != dst_folder_id,
        )
        .await
    }

    async fn imap_transfer_uids(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        src_folder_id: &str,
        dst_folder_id: &str,
        uids: &[i64],
        remove_source: bool,
    ) -> Result<Vec<(i64, i64)>, MailError> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        // Take the source membership under the same mailbox lock as the
        // destination UID allocation. A failed insert rolls back both changes.
        let source_sql = if remove_source {
            "DELETE FROM mail_message_folders WHERE mailbox_id = $1 AND folder_id = $2 AND imap_uid = $3 RETURNING message_id"
        } else {
            "SELECT message_id FROM mail_message_folders WHERE mailbox_id = $1 AND folder_id = $2 AND imap_uid = $3"
        };
        let now = Self::now_ms();
        let mut pairs = Vec::new();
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

                for &uid in uids {
                    let msg_id: Option<String> = sqlx::query_scalar(source_sql)
                        .bind(mailbox_id)
                        .bind(src_folder_id)
                        .bind(uid)
                        .fetch_optional(&mut *tx)
                        .await
                        .map_err(db_err)?;
                    let Some(mid) = msg_id else { continue };

                    let existing_dst_uid: Option<i64> = sqlx::query_scalar(
                        "SELECT imap_uid FROM mail_message_folders WHERE folder_id = $1 AND message_id = $2",
                    )
                    .bind(dst_folder_id)
                    .bind(&mid)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    let new_uid = if let Some(u) = existing_dst_uid {
                        u
                    } else {
                        let u: i64 = sqlx::query_scalar(
                            "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                        )
                        .bind(dst_folder_id)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        sqlx::query(
                            "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                             VALUES ($1, $2, $3, $4, $5, $6)",
                        )
                        .bind(workspace_id)
                        .bind(mailbox_id)
                        .bind(dst_folder_id)
                        .bind(&mid)
                        .bind(u)
                        .bind(now)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        sqlx::query("UPDATE mail_messages SET modseq = $1 WHERE id = $2")
                            .bind(modseq)
                            .bind(&mid)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                        u
                    };
                    pairs.push((uid, new_uid));
                }
                if pairs.is_empty() {
                    tx.rollback().await.map_err(db_err)?;
                    return Ok(pairs);
                }
                if remove_source {
                    recompute_folder_counts_sqlite(&mut tx, src_folder_id).await?;
                }
                recompute_folder_counts_sqlite(&mut tx, dst_folder_id).await?;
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

                for &uid in uids {
                    let msg_id: Option<String> = sqlx::query_scalar(source_sql)
                        .bind(mailbox_id)
                        .bind(src_folder_id)
                        .bind(uid as i32)
                        .fetch_optional(&mut *tx)
                        .await
                        .map_err(db_err)?;
                    let Some(mid) = msg_id else { continue };

                    let existing_dst_uid: Option<i32> = sqlx::query_scalar(
                        "SELECT imap_uid FROM mail_message_folders WHERE folder_id = $1 AND message_id = $2",
                    )
                    .bind(dst_folder_id)
                    .bind(&mid)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    let new_uid = if let Some(u) = existing_dst_uid {
                        u as i64
                    } else {
                        let u: i32 = sqlx::query_scalar(
                            "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                        )
                        .bind(dst_folder_id)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        sqlx::query(
                            "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                             VALUES ($1, $2, $3, $4, $5, $6)",
                        )
                        .bind(workspace_id)
                        .bind(mailbox_id)
                        .bind(dst_folder_id)
                        .bind(&mid)
                        .bind(u)
                        .bind(now)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?;
                        sqlx::query("UPDATE mail_messages SET modseq = $1 WHERE id = $2")
                            .bind(modseq)
                            .bind(&mid)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                        u as i64
                    };
                    pairs.push((uid, new_uid));
                }
                if pairs.is_empty() {
                    tx.rollback().await.map_err(db_err)?;
                    return Ok(pairs);
                }
                if remove_source {
                    recompute_folder_counts_pg(&mut tx, src_folder_id).await?;
                }
                recompute_folder_counts_pg(&mut tx, dst_folder_id).await?;
                tx.commit().await.map_err(db_err)?;
            }
        }

        let mut folder_ids = vec![dst_folder_id.to_string()];
        if remove_source {
            folder_ids.push(src_folder_id.to_string());
        }
        let _ = self
            .events
            .publish_modseq(mailbox_id, &ModseqEvent { folder_ids, modseq })
            .await;
        Ok(pairs)
    }

    pub async fn imap_expunge_uids(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        folder_id: &str,
        uids: &[i64],
    ) -> Result<Vec<i64>, MailError> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let metas = self.imap_fetch_uids(mailbox_id, folder_id, None).await?;
        let wanted: BTreeSet<i64> = uids.iter().copied().collect();
        let mut msg_ids = Vec::new();
        let mut expunged_uids = Vec::new();
        for m in metas {
            if wanted.contains(&m.imap_uid) {
                msg_ids.push(m.message_id);
                expunged_uids.push(m.imap_uid);
            }
        }
        if !msg_ids.is_empty() {
            self.expunge_folder(workspace_id, mailbox_id, folder_id, &msg_ids)
                .await?;
        }
        Ok(expunged_uids)
    }
}

fn apply_flag_op(
    op: FlagOp,
    cur: (bool, bool, bool, bool),
    mask: (bool, bool, bool, bool),
) -> (bool, bool, bool, bool) {
    match op {
        FlagOp::Set => mask,
        FlagOp::Add => (
            cur.0 || mask.0,
            cur.1 || mask.1,
            cur.2 || mask.2,
            cur.3 || mask.3,
        ),
        FlagOp::Remove => (
            cur.0 && !mask.0,
            cur.1 && !mask.1,
            cur.2 && !mask.2,
            cur.3 && !mask.3,
        ),
    }
}

fn str_to_outbox_state(s: &str) -> Result<OutboxState, MailError> {
    match s {
        "queued" => Ok(OutboxState::Queued),
        "sending" => Ok(OutboxState::Sending),
        "retrying" => Ok(OutboxState::Retrying),
        "accepted" | "sent" => Ok(OutboxState::Accepted),
        "bounced" | "failed" => Ok(OutboxState::Bounced),
        "expired" => Ok(OutboxState::Expired),
        other => Err(MailError::new(
            ErrorCode::Internal,
            format!("Unknown outbox state: {other}"),
        )),
    }
}

fn delivery_status_to_str(s: DeliveryStatus) -> &'static str {
    match s {
        DeliveryStatus::Queued => "queued",
        DeliveryStatus::Retrying => "retrying",
        DeliveryStatus::Delivered => "delivered",
        DeliveryStatus::Accepted => "accepted",
        DeliveryStatus::Bounced => "bounced",
        DeliveryStatus::Unavailable => "unavailable",
    }
}

fn decode_outbox_sqlite(row: &sqlx::sqlite::SqliteRow) -> Result<OutboxEntry, MailError> {
    Ok(OutboxEntry {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        send_id: row.get("send_id"),
        mailbox_id: row.get("mailbox_id"),
        rfc_message_id: row.get("rfc_message_id"),
        env_id: row.get("env_id"),
        mail_from: row.get("mail_from"),
        rcpt_to: row.get("rcpt_to"),
        rcpt_domain: row.get("rcpt_domain"),
        raw_blob_key: row.get("raw_blob_key"),
        state: str_to_outbox_state(row.get("state"))?,
        attempt_count: row.get::<i64, _>("attempt_count") as i32,
        next_retry_at: row.get("next_retry_at"),
        expires_at: row.get("expires_at"),
        lease_owner: row.get("lease_owner"),
        lease_until: row.get("lease_until"),
        remote_host: row.get("remote_host"),
        last_smtp_code: row
            .get::<Option<i64>, _>("last_smtp_code")
            .map(|c| c as i32),
        last_smtp_reply: row.get("last_smtp_reply"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

fn decode_outbox_pg(row: &sqlx::postgres::PgRow) -> Result<OutboxEntry, MailError> {
    Ok(OutboxEntry {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        send_id: row.get("send_id"),
        mailbox_id: row.get("mailbox_id"),
        rfc_message_id: row.get("rfc_message_id"),
        env_id: row.get("env_id"),
        mail_from: row.get("mail_from"),
        rcpt_to: row.get("rcpt_to"),
        rcpt_domain: row.get("rcpt_domain"),
        raw_blob_key: row.get("raw_blob_key"),
        state: str_to_outbox_state(row.get("state"))?,
        attempt_count: row.get::<i64, _>("attempt_count") as i32,
        next_retry_at: row.get("next_retry_at"),
        expires_at: row.get("expires_at"),
        lease_owner: row.get("lease_owner"),
        lease_until: row.get("lease_until"),
        remote_host: row.get("remote_host"),
        last_smtp_code: row
            .get::<Option<i64>, _>("last_smtp_code")
            .map(|c| c as i32),
        last_smtp_reply: row.get("last_smtp_reply"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

fn decode_imap_meta_sqlite(row: &sqlx::sqlite::SqliteRow) -> ImapMessageMeta {
    ImapMessageMeta {
        message_id: row.get("message_id"),
        imap_uid: row.get("imap_uid"),
        is_seen: row.get::<i64, _>("is_seen") != 0,
        is_flagged: row.get::<i64, _>("is_flagged") != 0,
        is_draft: row.get::<i64, _>("is_draft") != 0,
        is_answered: row.get::<i64, _>("is_answered") != 0,
        received_at: row.get("received_at"),
        raw_size: row.get("raw_size"),
        raw_blob_key: row.get("raw_blob_key"),
        modseq: row.get("modseq"),
        rfc_message_id: row.get("rfc_message_id"),
        subject: row.get("subject"),
        from_json: row.get("from_json"),
        to_json: row.get("to_json"),
    }
}

fn decode_imap_meta_pg(row: &sqlx::postgres::PgRow) -> ImapMessageMeta {
    ImapMessageMeta {
        message_id: row.get("message_id"),
        imap_uid: row.get("imap_uid"),
        is_seen: row.get::<i64, _>("is_seen") != 0,
        is_flagged: row.get::<i64, _>("is_flagged") != 0,
        is_draft: row.get::<i64, _>("is_draft") != 0,
        is_answered: row.get::<i64, _>("is_answered") != 0,
        received_at: row.get("received_at"),
        raw_size: row.get("raw_size"),
        raw_blob_key: row.get("raw_blob_key"),
        modseq: row.get("modseq"),
        rfc_message_id: row.get("rfc_message_id"),
        subject: row.get("subject"),
        from_json: row.get("from_json"),
        to_json: row.get("to_json"),
    }
}
