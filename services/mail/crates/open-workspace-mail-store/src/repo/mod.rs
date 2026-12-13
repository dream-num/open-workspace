//! Native mail repository (`MailStore`) over SQLite & PostgreSQL + `BlobStore` + `DkimKeySealer`.

pub mod messages;
pub mod outbox;

#[cfg(test)]
mod tests;

use crate::blob::BlobStore;
use crate::db::DbPool;
use crate::dkim::{format_dkim_dns_value, generate_dkim_keypair, DkimAlg, DkimKeySealer};
use bytes::Bytes;
use chrono::Utc;
use open_workspace_mail_model::api::{
    CreateFolderRequest, CreateMailboxRequest, DkimRecordItem, DkimRotateRequest,
    DkimRotateResponse, DomainProvisionRequest, DomainProvisionResponse, DomainRecord,
    FolderRecord, MailboxRecord, PatchMailboxRequest, RenameFolderRequest, RetainedAccessResponse,
};
use open_workspace_mail_model::events::MailEventSink;
use open_workspace_mail_model::{
    blob_key_for_sha256, ErrorCode, FolderRole, MailError, MailboxKind, MailboxStatus,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::collections::HashMap;
use std::io::Read;
use std::sync::Arc;
use uuid::Uuid;

use crate::should_compress_blob;

pub const MAX_DECOMPRESSED_BLOB_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_DECOMPRESSION_RATIO: usize = 10;
pub const VACATION_DEDUP_WINDOW_MS: i64 = 7 * 24 * 60 * 60 * 1_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredBlobInfo {
    pub blob_key: String,
    pub sha256: String,
    pub compression: String,
    pub raw_size: i64,
    pub stored_size: i64,
}

#[derive(Clone)]
pub struct DkimSigningMaterial {
    pub domain: String,
    pub selector: String,
    pub alg: DkimAlg,
    pub private_key_pem: String,
}

impl std::fmt::Debug for DkimSigningMaterial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DkimSigningMaterial")
            .field("domain", &self.domain)
            .field("selector", &self.selector)
            .field("alg", &self.alg)
            .field("private_key_pem", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MailboxJsonMeta {
    #[serde(default)]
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
    pub sent_log: HashMap<String, i64>,
    #[serde(default)]
    pub aliases: Vec<String>,
}

#[derive(Clone)]
pub struct MailStore {
    pub(crate) db: DbPool,
    pub(crate) blobs: Arc<dyn BlobStore>,
    pub(crate) sealer: Arc<DkimKeySealer>,
    pub(crate) events: Arc<dyn MailEventSink>,
}

impl MailStore {
    pub fn new(
        db: DbPool,
        blobs: Arc<dyn BlobStore>,
        sealer: Arc<DkimKeySealer>,
        events: Arc<dyn MailEventSink>,
    ) -> Self {
        Self {
            db,
            blobs,
            sealer,
            events,
        }
    }

    pub fn db(&self) -> &DbPool {
        &self.db
    }

    pub fn blobs(&self) -> &Arc<dyn BlobStore> {
        &self.blobs
    }

    pub fn sealer(&self) -> &Arc<DkimKeySealer> {
        &self.sealer
    }

    pub fn events(&self) -> &Arc<dyn MailEventSink> {
        &self.events
    }

    pub(crate) fn now_ms() -> i64 {
        Utc::now().timestamp_millis()
    }

    // -------------------------------------------------------------------------
    // Blobs & Garbage Collection
    // -------------------------------------------------------------------------

    pub async fn store_blob(
        &self,
        content_type: &str,
        raw: &[u8],
    ) -> Result<StoredBlobInfo, MailError> {
        let sha256 = hex::encode(Sha256::digest(raw));
        let raw_size = raw.len() as i64;
        let mut use_zstd = false;
        let mut payload_vec = raw.to_vec();

        if should_compress_blob(content_type, raw.len()) {
            let compressed = zstd::bulk::compress(raw, 3).map_err(|e| {
                MailError::new(ErrorCode::Internal, format!("Zstd compression failed: {e}"))
            })?;
            // Skip Zstd when > 64 KiB payloads compress above MAX_DECOMPRESSION_RATIO so
            // `get_blob_raw`'s strict 10:1 bomb guard never rejects legitimate stored blobs.
            let exceeds_ratio_cap = raw.len() > 64 * 1024
                && raw.len() > compressed.len().saturating_mul(MAX_DECOMPRESSION_RATIO);
            if !exceeds_ratio_cap && compressed.len() * 10 < raw.len() * 9 {
                use_zstd = true;
                payload_vec = compressed;
            }
        }

        let compression = if use_zstd { "zstd" } else { "none" }.to_string();
        let stored_size = payload_vec.len() as i64;
        let blob_key = blob_key_for_sha256(&sha256, use_zstd);
        let now = Self::now_ms();

        let sql = "INSERT INTO mail_blobs (blob_key, sha256, compression, raw_size, stored_size, ref_count, unreferenced_at, created_at)
                   VALUES ($1, $2, $3, $4, $5, 1, NULL, $6)
                   ON CONFLICT (blob_key) DO UPDATE SET ref_count = mail_blobs.ref_count + 1, unreferenced_at = NULL";
        match &self.db {
            DbPool::Sqlite(pool) => {
                exec_sqlite_with_retry(|| async {
                    sqlx::query(sql)
                        .bind(&blob_key)
                        .bind(&sha256)
                        .bind(&compression)
                        .bind(raw_size)
                        .bind(stored_size)
                        .bind(now)
                        .execute(pool)
                        .await
                        .map(|_| ())
                })
                .await?;
            }
            DbPool::Postgres(pool) => {
                sqlx::query(sql)
                    .bind(&blob_key)
                    .bind(&sha256)
                    .bind(&compression)
                    .bind(raw_size)
                    .bind(stored_size)
                    .bind(now)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
        }

        // Write physical bytes AFTER committing the DB ref-count claim so a
        // concurrent `gc_sweep_unreferenced` holding the row/write lock across
        // its DELETE + object removal can never unlink a freshly re-referenced blob.
        if let Err(err) = self
            .blobs
            .put_if_absent(&blob_key, Bytes::from(payload_vec))
            .await
        {
            let _ = self
                .release_blob_refs(std::slice::from_ref(&blob_key), now)
                .await;
            return Err(err);
        }

        Ok(StoredBlobInfo {
            blob_key,
            sha256,
            compression,
            raw_size,
            stored_size,
        })
    }

    pub async fn release_blob_refs(
        &self,
        blob_keys: &[String],
        now_ms: i64,
    ) -> Result<(), MailError> {
        for key in blob_keys {
            let sql = "UPDATE mail_blobs
                       SET ref_count = CASE WHEN ref_count > 1 THEN ref_count - 1 ELSE 0 END,
                           unreferenced_at = CASE WHEN ref_count <= 1 THEN $1 ELSE NULL END
                       WHERE blob_key = $2";
            match &self.db {
                DbPool::Sqlite(pool) => {
                    exec_sqlite_with_retry(|| async {
                        sqlx::query(sql)
                            .bind(now_ms)
                            .bind(key)
                            .execute(pool)
                            .await
                            .map(|_| ())
                    })
                    .await?;
                }
                DbPool::Postgres(pool) => {
                    sqlx::query(sql)
                        .bind(now_ms)
                        .bind(key)
                        .execute(pool)
                        .await
                        .map_err(db_err)?;
                }
            }
        }
        Ok(())
    }

    /// Reads and (if Zstd-compressed) decompresses a blob while enforcing the 10:1 decompression
    /// ratio cap and 50 MiB maximum decoded size cap.
    pub async fn get_blob_raw(&self, blob_key: &str) -> Result<(Bytes, String), MailError> {
        let meta: Option<(String, i64)> = match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query_as("SELECT compression, raw_size FROM mail_blobs WHERE blob_key = $1")
                    .bind(blob_key)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?
            }
            DbPool::Postgres(pool) => {
                sqlx::query_as("SELECT compression, raw_size FROM mail_blobs WHERE blob_key = $1")
                    .bind(blob_key)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?
            }
        };

        self.read_blob(blob_key, meta).await
    }

    /// SELECT already loaded the uncompressed size. For keys produced by
    /// store_blob the suffix also records the compression, so a mailbox scan
    /// needs no additional SQL query per message. Keep the metadata lookup
    /// for unfamiliar keys and use the same decoder and limits in both paths.
    pub async fn imap_message_bytes(
        &self,
        message: &outbox::ImapMessageMeta,
    ) -> Result<Bytes, MailError> {
        let key = &message.raw_blob_key;
        let compression = if key.ends_with(".zst") {
            "zstd"
        } else if key.ends_with(".raw") {
            "none"
        } else {
            return self.get_blob_raw(key).await.map(|(bytes, _)| bytes);
        };
        self.read_blob(key, Some((compression.to_string(), message.raw_size)))
            .await
            .map(|(bytes, _)| bytes)
    }

    async fn read_blob(
        &self,
        blob_key: &str,
        meta: Option<(String, i64)>,
    ) -> Result<(Bytes, String), MailError> {
        let stored = self.blobs.get(blob_key).await?;
        let compression = meta.as_ref().map(|(c, _)| c.clone());
        let expected_raw_size = meta.as_ref().map(|(_, r)| (*r).max(0) as usize);
        let is_zstd = compression
            .as_deref()
            .map(|c| c == "zstd")
            .unwrap_or_else(|| blob_key.ends_with(".zst"));

        if !is_zstd {
            if stored.len() > MAX_DECOMPRESSED_BLOB_BYTES {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "Blob exceeds maximum 50 MiB limit.",
                ));
            }
            return Ok((stored, compression.unwrap_or_else(|| "none".to_string())));
        }

        let max_by_ratio = stored.len().saturating_mul(MAX_DECOMPRESSION_RATIO);
        let hard_cap = match expected_raw_size {
            Some(rs) => {
                if rs > MAX_DECOMPRESSED_BLOB_BYTES {
                    return Err(MailError::new(
                        ErrorCode::InvalidInput,
                        "Blob exceeds maximum 50 MiB limit.",
                    ));
                }
                if rs > 64 * 1024 {
                    rs.min(max_by_ratio).min(MAX_DECOMPRESSED_BLOB_BYTES)
                } else {
                    rs.min(MAX_DECOMPRESSED_BLOB_BYTES)
                }
            }
            None => max_by_ratio.min(MAX_DECOMPRESSED_BLOB_BYTES),
        };
        let mut decoder = zstd::stream::read::Decoder::new(stored.as_ref()).map_err(|e| {
            MailError::new(ErrorCode::InvalidInput, format!("Invalid zstd stream: {e}"))
        })?;
        let mut out = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            let n = decoder.read(&mut chunk).map_err(|e| {
                MailError::new(ErrorCode::InvalidInput, format!("Zstd decode failed: {e}"))
            })?;
            if n == 0 {
                break;
            }
            if out.len().saturating_add(n) > hard_cap {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    format!(
                        "Decompression bomb rejected: output exceeds {hard_cap} bytes (10:1 / 50 MiB cap)."
                    ),
                ));
            }
            out.extend_from_slice(&chunk[..n]);
        }

        Ok((Bytes::from(out), "zstd".to_string()))
    }

    pub async fn get_blob_range(
        &self,
        blob_key: &str,
        start: u64,
        end_inclusive: Option<u64>,
    ) -> Result<Bytes, MailError> {
        let compression: Option<String> = match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query_scalar("SELECT compression FROM mail_blobs WHERE blob_key = $1")
                    .bind(blob_key)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?
            }
            DbPool::Postgres(pool) => {
                sqlx::query_scalar("SELECT compression FROM mail_blobs WHERE blob_key = $1")
                    .bind(blob_key)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?
            }
        };
        let is_zstd = compression
            .as_deref()
            .map(|c| c == "zstd")
            .unwrap_or_else(|| blob_key.ends_with(".zst"));
        if !is_zstd {
            return self.blobs.get_range(blob_key, start, end_inclusive).await;
        }
        if let Some(end) = end_inclusive {
            if end < start {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "Invalid byte range: end < start.",
                ));
            }
        }
        let (raw, _) = self.get_blob_raw(blob_key).await?;
        let start_idx = start as usize;
        if raw.is_empty() && start_idx == 0 {
            return Ok(Bytes::new());
        }
        if start_idx >= raw.len() {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Requested byte range exceeds blob length.",
            ));
        }
        let end_idx = match end_inclusive {
            Some(end) => (end as usize + 1).min(raw.len()),
            None => raw.len(),
        };
        Ok(raw.slice(start_idx..end_idx))
    }

    pub async fn gc_sweep_unreferenced(
        &self,
        now_ms: i64,
        grace_ms: i64,
    ) -> Result<u64, MailError> {
        let cutoff = now_ms - grace_ms;
        let candidates: Vec<String> = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_scalar(
                "SELECT blob_key FROM mail_blobs WHERE ref_count = 0 AND unreferenced_at IS NOT NULL AND unreferenced_at <= $1",
            )
            .bind(cutoff)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
            DbPool::Postgres(pool) => sqlx::query_scalar(
                "SELECT blob_key FROM mail_blobs WHERE ref_count = 0 AND unreferenced_at IS NOT NULL AND unreferenced_at <= $1",
            )
            .bind(cutoff)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
        };

        let mut deleted = 0u64;
        for key in candidates {
            // Atomically claim the unreferenced row inside a transaction before
            // unlinking the physical object so concurrent `store_blob` calls for
            // the same SHA-256 content either block until unlink completes (and
            // then rewrite via `put_if_absent`) or commit first (causing
            // `rows_affected == 0` here so GC skips unlinking).
            let delete_sql = "DELETE FROM mail_blobs
                              WHERE blob_key = $1 AND ref_count = 0
                                AND unreferenced_at IS NOT NULL AND unreferenced_at <= $2";
            match &self.db {
                DbPool::Sqlite(pool) => {
                    let mut tx = pool.begin().await.map_err(db_err)?;
                    let rows_affected = sqlx::query(delete_sql)
                        .bind(&key)
                        .bind(cutoff)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?
                        .rows_affected();
                    if rows_affected > 0 {
                        self.blobs.delete(&key).await?;
                        tx.commit().await.map_err(db_err)?;
                        deleted += 1;
                    } else {
                        let _ = tx.rollback().await;
                    }
                }
                DbPool::Postgres(pool) => {
                    let mut tx = pool.begin().await.map_err(db_err)?;
                    let rows_affected = sqlx::query(delete_sql)
                        .bind(&key)
                        .bind(cutoff)
                        .execute(&mut *tx)
                        .await
                        .map_err(db_err)?
                        .rows_affected();
                    if rows_affected > 0 {
                        self.blobs.delete(&key).await?;
                        tx.commit().await.map_err(db_err)?;
                        deleted += 1;
                    } else {
                        let _ = tx.rollback().await;
                    }
                }
            }
        }
        Ok(deleted)
    }

    // -------------------------------------------------------------------------
    // Domains, DKIM & Aliases
    // -------------------------------------------------------------------------

    pub async fn provision_domain(
        &self,
        req: &DomainProvisionRequest,
    ) -> Result<DomainProvisionResponse, MailError> {
        let domain = req.domain.trim().to_ascii_lowercase();
        if domain.is_empty() || !domain.contains('.') {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                format!("Invalid domain: {}", req.domain),
            ));
        }

        if let Some(existing) = self.get_domain_by_name(&domain).await? {
            if existing.workspace_id != req.workspace_id {
                return Err(MailError::new(
                    ErrorCode::Conflict,
                    format!("Domain {domain} is already provisioned by another workspace."),
                ));
            }
            let dns_name = format!("{}._domainkey.{}", existing.dkim_selector, existing.domain);
            let dns_value = format_dkim_dns_value(&existing.dkim_alg, &existing.dkim_public_key);
            return Ok(DomainProvisionResponse {
                domain: existing.domain,
                verified: existing.verified,
                dkim_selector: existing.dkim_selector,
                dkim_alg: existing.dkim_alg,
                dkim_public_key: existing.dkim_public_key,
                dkim_dns_name: dns_name,
                dkim_dns_value: dns_value,
                outbound_mode: existing.outbound_mode,
            });
        }

        let selector = req
            .dkim_selector
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("ow1")
            .to_string();
        let alg = DkimAlg::parse(req.dkim_alg.as_deref())?;
        let keypair = generate_dkim_keypair(&domain, &selector, alg)?;
        let secret_ref = self.sealer.seal(keypair.private_key_pem.as_bytes())?;
        let id = Uuid::new_v4().to_string();
        let now = Self::now_ms();

        let sql = "INSERT INTO mail_domains (id, workspace_id, domain, verified, dkim_selector, dkim_alg, dkim_public_key, dkim_secret_ref, outbound_mode, created_at, updated_at)
                   VALUES ($1, $2, $3, 1, $4, $5, $6, $7, 'direct', $8, $9)";
        let res = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query(sql)
                .bind(&id)
                .bind(&req.workspace_id)
                .bind(&domain)
                .bind(&keypair.selector)
                .bind(alg.as_str())
                .bind(&keypair.public_key_b64)
                .bind(&secret_ref)
                .bind(now)
                .bind(now)
                .execute(pool)
                .await
                .map(|_| ()),
            DbPool::Postgres(pool) => sqlx::query(sql)
                .bind(&id)
                .bind(&req.workspace_id)
                .bind(&domain)
                .bind(&keypair.selector)
                .bind(alg.as_str())
                .bind(&keypair.public_key_b64)
                .bind(&secret_ref)
                .bind(now)
                .bind(now)
                .execute(pool)
                .await
                .map(|_| ()),
        };
        if let Err(e) = res {
            // Handle concurrent race on UNIQUE(domain).
            if let Some(existing) = self.get_domain_by_name(&domain).await? {
                if existing.workspace_id == req.workspace_id {
                    return Ok(DomainProvisionResponse {
                        domain: existing.domain.clone(),
                        verified: existing.verified,
                        dkim_selector: existing.dkim_selector.clone(),
                        dkim_alg: existing.dkim_alg.clone(),
                        dkim_public_key: existing.dkim_public_key.clone(),
                        dkim_dns_name: format!(
                            "{}._domainkey.{}",
                            existing.dkim_selector, existing.domain
                        ),
                        dkim_dns_value: format_dkim_dns_value(
                            &existing.dkim_alg,
                            &existing.dkim_public_key,
                        ),
                        outbound_mode: existing.outbound_mode,
                    });
                }
                return Err(MailError::new(
                    ErrorCode::Conflict,
                    format!("Domain {domain} is owned by another workspace."),
                ));
            }
            return Err(db_err(e));
        }

        Ok(DomainProvisionResponse {
            domain,
            verified: true,
            dkim_selector: keypair.selector,
            dkim_alg: alg.as_str().to_string(),
            dkim_public_key: keypair.public_key_b64,
            dkim_dns_name: keypair.dns_name,
            dkim_dns_value: keypair.dns_value,
            outbound_mode: "direct".to_string(),
        })
    }

    pub async fn get_domain(
        &self,
        workspace_id: &str,
        domain: &str,
    ) -> Result<Option<DomainRecord>, MailError> {
        let dom = domain.trim().to_ascii_lowercase();
        let sql_sqlite = "SELECT id, workspace_id, domain, verified, dkim_selector, dkim_alg, dkim_public_key, dkim_next_selector, dkim_next_public_key, outbound_mode, created_at, updated_at
                          FROM mail_domains WHERE workspace_id = $1 AND domain = $2";
        let sql_pg = "SELECT id, workspace_id, domain, verified::BIGINT AS verified, dkim_selector, dkim_alg, dkim_public_key, dkim_next_selector, dkim_next_public_key, outbound_mode, created_at, updated_at
                      FROM mail_domains WHERE workspace_id = $1 AND domain = $2";
        match &self.db {
            DbPool::Sqlite(pool) => {
                let row = sqlx::query(sql_sqlite)
                    .bind(workspace_id)
                    .bind(&dom)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                Ok(row.as_ref().map(decode_domain_row_sqlite))
            }
            DbPool::Postgres(pool) => {
                let row = sqlx::query(sql_pg)
                    .bind(workspace_id)
                    .bind(&dom)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                Ok(row.as_ref().map(decode_domain_row_pg))
            }
        }
    }

    pub async fn get_domain_by_name(
        &self,
        domain: &str,
    ) -> Result<Option<DomainRecord>, MailError> {
        let dom = domain.trim().to_ascii_lowercase();
        let sql_sqlite = "SELECT id, workspace_id, domain, verified, dkim_selector, dkim_alg, dkim_public_key, dkim_next_selector, dkim_next_public_key, outbound_mode, created_at, updated_at
                          FROM mail_domains WHERE domain = $1";
        let sql_pg = "SELECT id, workspace_id, domain, verified::BIGINT AS verified, dkim_selector, dkim_alg, dkim_public_key, dkim_next_selector, dkim_next_public_key, outbound_mode, created_at, updated_at
                      FROM mail_domains WHERE domain = $1";
        match &self.db {
            DbPool::Sqlite(pool) => {
                let row = sqlx::query(sql_sqlite)
                    .bind(&dom)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                Ok(row.as_ref().map(decode_domain_row_sqlite))
            }
            DbPool::Postgres(pool) => {
                let row = sqlx::query(sql_pg)
                    .bind(&dom)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                Ok(row.as_ref().map(decode_domain_row_pg))
            }
        }
    }

    pub async fn list_domains(&self, workspace_id: &str) -> Result<Vec<DomainRecord>, MailError> {
        let sql_sqlite = "SELECT id, workspace_id, domain, verified, dkim_selector, dkim_alg, dkim_public_key, dkim_next_selector, dkim_next_public_key, outbound_mode, created_at, updated_at
                          FROM mail_domains WHERE workspace_id = $1 ORDER BY domain ASC";
        let sql_pg = "SELECT id, workspace_id, domain, verified::BIGINT AS verified, dkim_selector, dkim_alg, dkim_public_key, dkim_next_selector, dkim_next_public_key, outbound_mode, created_at, updated_at
                      FROM mail_domains WHERE workspace_id = $1 ORDER BY domain ASC";
        match &self.db {
            DbPool::Sqlite(pool) => {
                let rows = sqlx::query(sql_sqlite)
                    .bind(workspace_id)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                Ok(rows.iter().map(decode_domain_row_sqlite).collect())
            }
            DbPool::Postgres(pool) => {
                let rows = sqlx::query(sql_pg)
                    .bind(workspace_id)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                Ok(rows.iter().map(decode_domain_row_pg).collect())
            }
        }
    }

    pub async fn get_dkim_records(
        &self,
        workspace_id: &str,
        domain: &str,
    ) -> Result<Vec<DkimRecordItem>, MailError> {
        let rec = self
            .get_domain(workspace_id, domain)
            .await?
            .ok_or_else(|| {
                MailError::new(ErrorCode::NotFound, format!("Domain {domain} not found."))
            })?;
        let mut items = vec![DkimRecordItem {
            selector: rec.dkim_selector.clone(),
            alg: rec.dkim_alg.clone(),
            public_key: rec.dkim_public_key.clone(),
            value: format_dkim_dns_value(&rec.dkim_alg, &rec.dkim_public_key),
        }];
        if let (Some(next_sel), Some(next_pub)) = (rec.dkim_next_selector, rec.dkim_next_public_key)
        {
            items.push(DkimRecordItem {
                selector: next_sel,
                alg: rec.dkim_alg.clone(),
                public_key: next_pub.clone(),
                value: format_dkim_dns_value(&rec.dkim_alg, &next_pub),
            });
        }
        Ok(items)
    }

    pub async fn get_dkim_signing_material(
        &self,
        domain: &str,
    ) -> Result<Option<DkimSigningMaterial>, MailError> {
        let dom = domain.trim().to_ascii_lowercase();
        let row: Option<(String, String, String)> = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_as(
                "SELECT dkim_selector, dkim_alg, dkim_secret_ref FROM mail_domains WHERE domain = $1",
            )
            .bind(&dom)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?,
            DbPool::Postgres(pool) => sqlx::query_as(
                "SELECT dkim_selector, dkim_alg, dkim_secret_ref FROM mail_domains WHERE domain = $1",
            )
            .bind(&dom)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?,
        };
        let Some((selector, alg_str, secret_ref)) = row else {
            return Ok(None);
        };
        let alg = DkimAlg::parse(Some(&alg_str))?;
        let raw_pem = self.sealer.open(&secret_ref)?;
        let private_key_pem = String::from_utf8(raw_pem).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("Invalid DKIM PEM UTF-8: {e}"))
        })?;
        Ok(Some(DkimSigningMaterial {
            domain: dom,
            selector,
            alg,
            private_key_pem,
        }))
    }

    pub async fn rotate_dkim(
        &self,
        workspace_id: &str,
        domain: &str,
        req: &DkimRotateRequest,
    ) -> Result<DkimRotateResponse, MailError> {
        let dom = domain.trim().to_ascii_lowercase();
        let rec = self.get_domain(workspace_id, &dom).await?.ok_or_else(|| {
            MailError::new(ErrorCode::NotFound, format!("Domain {dom} not found."))
        })?;
        let now = Self::now_ms();

        if req.promote == Some(true) {
            let row: Option<(Option<String>, Option<String>, Option<String>)> = match &self.db {
                DbPool::Sqlite(pool) => sqlx::query_as(
                    "SELECT dkim_next_selector, dkim_next_public_key, dkim_next_secret_ref FROM mail_domains WHERE id = $1",
                )
                .bind(&rec.id)
                .fetch_optional(pool)
                .await
                .map_err(db_err)?,
                DbPool::Postgres(pool) => sqlx::query_as(
                    "SELECT dkim_next_selector, dkim_next_public_key, dkim_next_secret_ref FROM mail_domains WHERE id = $1",
                )
                .bind(&rec.id)
                .fetch_optional(pool)
                .await
                .map_err(db_err)?,
            };
            let Some((Some(next_sel), Some(next_pub), Some(next_secret))) = row else {
                return Err(MailError::new(
                    ErrorCode::PreconditionFailed,
                    "No staged dkim_next key exists to promote.",
                ));
            };
            let sql = "UPDATE mail_domains
                       SET dkim_selector = $1, dkim_public_key = $2, dkim_secret_ref = $3,
                           dkim_next_selector = NULL, dkim_next_public_key = NULL, dkim_next_secret_ref = NULL,
                           updated_at = $4
                       WHERE id = $5";
            match &self.db {
                DbPool::Sqlite(pool) => {
                    sqlx::query(sql)
                        .bind(&next_sel)
                        .bind(&next_pub)
                        .bind(&next_secret)
                        .bind(now)
                        .bind(&rec.id)
                        .execute(pool)
                        .await
                        .map_err(db_err)?;
                }
                DbPool::Postgres(pool) => {
                    sqlx::query(sql)
                        .bind(&next_sel)
                        .bind(&next_pub)
                        .bind(&next_secret)
                        .bind(now)
                        .bind(&rec.id)
                        .execute(pool)
                        .await
                        .map_err(db_err)?;
                }
            }
            return Ok(DkimRotateResponse {
                domain: rec.domain.clone(),
                dkim_selector: next_sel.clone(),
                dkim_alg: rec.dkim_alg.clone(),
                dkim_public_key: next_pub.clone(),
                dkim_dns_name: format!("{next_sel}._domainkey.{}", rec.domain),
                dkim_dns_value: format_dkim_dns_value(&rec.dkim_alg, &next_pub),
                dkim_next_selector: None,
                dkim_next_public_key: None,
                dkim_next_dns_name: None,
                dkim_next_dns_value: None,
                promoted: true,
            });
        }

        let alg = match req.alg.as_deref() {
            Some(a) => DkimAlg::parse(Some(a))?,
            None => DkimAlg::parse(Some(&rec.dkim_alg))?,
        };
        let next_selector = req
            .selector
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("ow-{}", now / 1000));
        if next_selector == rec.dkim_selector {
            return Err(MailError::new(
                ErrorCode::Conflict,
                "Next DKIM selector must differ from active selector.",
            ));
        }
        let keypair = generate_dkim_keypair(&dom, &next_selector, alg)?;
        let secret_ref = self.sealer.seal(keypair.private_key_pem.as_bytes())?;

        let sql = "UPDATE mail_domains
                   SET dkim_next_selector = $1, dkim_next_public_key = $2, dkim_next_secret_ref = $3, updated_at = $4
                   WHERE id = $5";
        match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query(sql)
                    .bind(&keypair.selector)
                    .bind(&keypair.public_key_b64)
                    .bind(&secret_ref)
                    .bind(now)
                    .bind(&rec.id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                sqlx::query(sql)
                    .bind(&keypair.selector)
                    .bind(&keypair.public_key_b64)
                    .bind(&secret_ref)
                    .bind(now)
                    .bind(&rec.id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?;
            }
        }

        Ok(DkimRotateResponse {
            domain: rec.domain.clone(),
            dkim_selector: rec.dkim_selector.clone(),
            dkim_alg: rec.dkim_alg.clone(),
            dkim_public_key: rec.dkim_public_key.clone(),
            dkim_dns_name: format!("{}._domainkey.{}", rec.dkim_selector, rec.domain),
            dkim_dns_value: format_dkim_dns_value(&rec.dkim_alg, &rec.dkim_public_key),
            dkim_next_selector: Some(keypair.selector),
            dkim_next_public_key: Some(keypair.public_key_b64),
            dkim_next_dns_name: Some(keypair.dns_name),
            dkim_next_dns_value: Some(keypair.dns_value),
            promoted: false,
        })
    }

    pub async fn set_alias(
        &self,
        workspace_id: &str,
        target_mailbox_id: &str,
        alias: &str,
        present: bool,
    ) -> Result<(), MailError> {
        let clean_alias = alias.trim().to_ascii_lowercase();
        if clean_alias.is_empty() || !clean_alias.contains('@') {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                format!("Invalid alias address: {alias}"),
            ));
        }

        let now = Self::now_ms();
        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut conn = acquire_sqlite_immediate(pool).await?;
                let res: Result<(), MailError> = async {
                    let rows = sqlx::query(
                        "SELECT id, address, status, vacation_json FROM mail_mailboxes WHERE workspace_id = $1 ORDER BY id",
                    )
                    .bind(workspace_id)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(db_err)?;

                    let mut target_meta: Option<MailboxJsonMeta> = None;
                    for row in &rows {
                        let id: String = row.get("id");
                        let addr: String = row.get("address");
                        let status: String = row.get("status");
                        let raw_meta: Option<String> = row.get("vacation_json");
                        if id == target_mailbox_id {
                            target_meta = Some(decode_mailbox_meta(raw_meta.as_deref())?);
                        } else if present && status == "active" && addr.eq_ignore_ascii_case(&clean_alias) {
                            return Err(MailError::new(
                                ErrorCode::Conflict,
                                format!("Address {clean_alias} already belongs to an active mailbox."),
                            ));
                        }
                    }
                    let mut meta = target_meta.ok_or_else(|| {
                        MailError::new(ErrorCode::NotFound, "Target mailbox not found.")
                    })?;

                    if present {
                        for row in &rows {
                            let id: String = row.get("id");
                            if id == target_mailbox_id {
                                continue;
                            }
                            let raw_meta: Option<String> = row.get("vacation_json");
                            let mut other_meta = decode_mailbox_meta(raw_meta.as_deref())?;
                            if other_meta.aliases.iter().any(|a| a == &clean_alias) {
                                other_meta.aliases.retain(|a| a != &clean_alias);
                                let json = serde_json::to_string(&other_meta).map_err(|e| {
                                    MailError::new(
                                        ErrorCode::Internal,
                                        format!("JSON encode failed: {e}"),
                                    )
                                })?;
                                sqlx::query(
                                    "UPDATE mail_mailboxes SET vacation_json = $1, updated_at = $2 WHERE id = $3",
                                )
                                .bind(&json)
                                .bind(now)
                                .bind(&id)
                                .execute(&mut *conn)
                                .await
                                .map_err(db_err)?;
                            }
                        }
                        if !meta.aliases.iter().any(|a| a == &clean_alias) {
                            meta.aliases.push(clean_alias);
                        }
                    } else {
                        meta.aliases.retain(|a| a != &clean_alias);
                    }

                    let json = serde_json::to_string(&meta).map_err(|e| {
                        MailError::new(ErrorCode::Internal, format!("JSON encode failed: {e}"))
                    })?;
                    sqlx::query(
                        "UPDATE mail_mailboxes SET vacation_json = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4",
                    )
                    .bind(&json)
                    .bind(now)
                    .bind(workspace_id)
                    .bind(target_mailbox_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    Ok(())
                }
                .await;

                match res {
                    Ok(()) => {
                        sqlx::query("COMMIT")
                            .execute(&mut *conn)
                            .await
                            .map_err(db_err)?;
                        Ok(())
                    }
                    Err(e) => {
                        let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                        Err(e)
                    }
                }
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                let rows = sqlx::query(
                    "SELECT id, address, status, vacation_json FROM mail_mailboxes WHERE workspace_id = $1 ORDER BY id FOR UPDATE",
                )
                .bind(workspace_id)
                .fetch_all(&mut *tx)
                .await
                .map_err(db_err)?;

                let mut target_meta: Option<MailboxJsonMeta> = None;
                for row in &rows {
                    let id: String = row.get("id");
                    let addr: String = row.get("address");
                    let status: String = row.get("status");
                    let raw_meta: Option<String> = row.get("vacation_json");
                    if id == target_mailbox_id {
                        target_meta = Some(decode_mailbox_meta(raw_meta.as_deref())?);
                    } else if present
                        && status == "active"
                        && addr.eq_ignore_ascii_case(&clean_alias)
                    {
                        tx.rollback().await.map_err(db_err)?;
                        return Err(MailError::new(
                            ErrorCode::Conflict,
                            format!("Address {clean_alias} already belongs to an active mailbox."),
                        ));
                    }
                }
                let Some(mut meta) = target_meta else {
                    tx.rollback().await.map_err(db_err)?;
                    return Err(MailError::new(
                        ErrorCode::NotFound,
                        "Target mailbox not found.",
                    ));
                };

                if present {
                    for row in &rows {
                        let id: String = row.get("id");
                        if id == target_mailbox_id {
                            continue;
                        }
                        let raw_meta: Option<String> = row.get("vacation_json");
                        let mut other_meta = decode_mailbox_meta(raw_meta.as_deref())?;
                        if other_meta.aliases.iter().any(|a| a == &clean_alias) {
                            other_meta.aliases.retain(|a| a != &clean_alias);
                            let json = serde_json::to_string(&other_meta).map_err(|e| {
                                MailError::new(
                                    ErrorCode::Internal,
                                    format!("JSON encode failed: {e}"),
                                )
                            })?;
                            sqlx::query(
                                "UPDATE mail_mailboxes SET vacation_json = $1, updated_at = $2 WHERE id = $3",
                            )
                            .bind(&json)
                            .bind(now)
                            .bind(&id)
                            .execute(&mut *tx)
                            .await
                            .map_err(db_err)?;
                        }
                    }
                    if !meta.aliases.iter().any(|a| a == &clean_alias) {
                        meta.aliases.push(clean_alias);
                    }
                } else {
                    meta.aliases.retain(|a| a != &clean_alias);
                }

                let json = serde_json::to_string(&meta).map_err(|e| {
                    MailError::new(ErrorCode::Internal, format!("JSON encode failed: {e}"))
                })?;
                sqlx::query(
                    "UPDATE mail_mailboxes SET vacation_json = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4",
                )
                .bind(&json)
                .bind(now)
                .bind(workspace_id)
                .bind(target_mailbox_id)
                .execute(&mut *tx)
                .await
                .map_err(db_err)?;
                tx.commit().await.map_err(db_err)?;
                Ok(())
            }
        }
    }

    pub async fn resolve_alias(
        &self,
        workspace_id: &str,
        address: &str,
    ) -> Result<Option<MailboxRecord>, MailError> {
        let clean = address.trim().to_ascii_lowercase();
        if let Some(direct) = self.get_mailbox_by_address(workspace_id, &clean).await? {
            return Ok(Some(direct));
        }
        let like_pattern = format!("%\"{clean}\"%");
        let candidate_ids: Vec<String> = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_scalar(
                "SELECT id FROM mail_mailboxes WHERE workspace_id = $1 AND status = 'active' AND vacation_json LIKE $2",
            )
            .bind(workspace_id)
            .bind(&like_pattern)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
            DbPool::Postgres(pool) => sqlx::query_scalar(
                "SELECT id FROM mail_mailboxes WHERE workspace_id = $1 AND status = 'active' AND vacation_json LIKE $2",
            )
            .bind(workspace_id)
            .bind(&like_pattern)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
        };
        for id in candidate_ids {
            let meta = self.read_mailbox_meta(&id).await?;
            if meta.aliases.iter().any(|a| a.eq_ignore_ascii_case(&clean)) {
                return self.get_mailbox_by_id(workspace_id, &id).await;
            }
        }
        Ok(None)
    }

    pub(crate) async fn read_mailbox_meta(
        &self,
        mailbox_id: &str,
    ) -> Result<MailboxJsonMeta, MailError> {
        let raw: Option<Option<String>> = match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query_scalar("SELECT vacation_json FROM mail_mailboxes WHERE id = $1")
                    .bind(mailbox_id)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?
            }
            DbPool::Postgres(pool) => {
                sqlx::query_scalar("SELECT vacation_json FROM mail_mailboxes WHERE id = $1")
                    .bind(mailbox_id)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?
            }
        };
        decode_mailbox_meta(raw.flatten().as_deref())
    }

    pub(crate) async fn update_mailbox_meta<F>(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        mut f: F,
    ) -> Result<(), MailError>
    where
        F: FnMut(&mut MailboxJsonMeta),
    {
        let now = Self::now_ms();
        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut conn = acquire_sqlite_immediate(pool).await?;
                let res: Result<(), MailError> = async {
                    let raw: Option<Option<String>> = sqlx::query_scalar(
                        "SELECT vacation_json FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    let Some(opt_json) = raw else {
                        return Err(MailError::new(ErrorCode::NotFound, "Mailbox not found."));
                    };
                    let mut meta = decode_mailbox_meta(opt_json.as_deref())?;
                    f(&mut meta);
                    let json = serde_json::to_string(&meta).map_err(|e| {
                        MailError::new(ErrorCode::Internal, format!("JSON encode failed: {e}"))
                    })?;
                    sqlx::query(
                        "UPDATE mail_mailboxes SET vacation_json = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4",
                    )
                    .bind(&json)
                    .bind(now)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    Ok(())
                }
                .await;

                match res {
                    Ok(()) => {
                        sqlx::query("COMMIT")
                            .execute(&mut *conn)
                            .await
                            .map_err(db_err)?;
                        Ok(())
                    }
                    Err(e) => {
                        let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                        Err(e)
                    }
                }
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                let raw: Option<Option<String>> = sqlx::query_scalar(
                    "SELECT vacation_json FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(db_err)?;
                let Some(opt_json) = raw else {
                    tx.rollback().await.map_err(db_err)?;
                    return Err(MailError::new(ErrorCode::NotFound, "Mailbox not found."));
                };
                let mut meta = decode_mailbox_meta(opt_json.as_deref())?;
                f(&mut meta);
                let json = serde_json::to_string(&meta).map_err(|e| {
                    MailError::new(ErrorCode::Internal, format!("JSON encode failed: {e}"))
                })?;
                sqlx::query(
                    "UPDATE mail_mailboxes SET vacation_json = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4",
                )
                .bind(&json)
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .execute(&mut *tx)
                .await
                .map_err(db_err)?;
                tx.commit().await.map_err(db_err)?;
                Ok(())
            }
        }
    }

    // -------------------------------------------------------------------------
    // Mailboxes, Retention & Folders
    // -------------------------------------------------------------------------

    pub async fn create_mailbox(
        &self,
        req: &CreateMailboxRequest,
    ) -> Result<MailboxRecord, MailError> {
        let address = req.address.trim().to_ascii_lowercase();
        let (_, domain_part) = address.split_once('@').ok_or_else(|| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!("Invalid email address: {}", req.address),
            )
        })?;

        let domain_id = match &req.domain_id {
            Some(id) if !id.trim().is_empty() => id.trim().to_string(),
            _ => {
                let dom = self
                    .get_domain(&req.workspace_id, domain_part)
                    .await?
                    .ok_or_else(|| {
                        MailError::new(
                            ErrorCode::PreconditionFailed,
                            format!("Domain {domain_part} is not provisioned in workspace."),
                        )
                    })?;
                dom.id
            }
        };

        let mailbox_id = Uuid::new_v4().to_string();
        let now = Self::now_ms();
        let display_name = req.display_name.clone().unwrap_or_default();
        let quota_bytes = req.quota_bytes.unwrap_or(10_737_418_240);
        let kind_str = mailbox_kind_to_str(req.kind);
        let uid_validity = ((now / 1000).max(1) & 0x7fff_ffff) as i32;

        let system_folders: [(&str, &str); 6] = [
            ("Inbox", "inbox"),
            ("Sent", "sent"),
            ("Drafts", "drafts"),
            ("Archive", "archive"),
            ("Spam", "spam"),
            ("Trash", "trash"),
        ];

        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                sqlx::query(
                    "INSERT INTO mail_mailboxes (id, workspace_id, domain_id, address, kind, status, display_name, text_signature, version, modseq, quota_bytes, used_bytes, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, $5, 'active', $6, '', 1, 1, $7, 0, $8, $9)",
                )
                .bind(&mailbox_id)
                .bind(&req.workspace_id)
                .bind(&domain_id)
                .bind(&address)
                .bind(kind_str)
                .bind(&display_name)
                .bind(quota_bytes)
                .bind(now)
                .bind(now)
                .execute(&mut *tx)
                .await
                .map_err(map_conflict_err)?;

                for (name, role) in system_folders {
                    let fid = Uuid::new_v4().to_string();
                    sqlx::query(
                        "INSERT INTO mail_folders (id, workspace_id, mailbox_id, name, role, parent_id, uid_validity, next_uid, total_count, unread_count, created_at)
                         VALUES ($1, $2, $3, $4, $5, NULL, $6, 1, 0, 0, $7)",
                    )
                    .bind(&fid)
                    .bind(&req.workspace_id)
                    .bind(&mailbox_id)
                    .bind(name)
                    .bind(role)
                    .bind(uid_validity as i64)
                    .bind(now)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                }
                tx.commit().await.map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                sqlx::query(
                    "INSERT INTO mail_mailboxes (id, workspace_id, domain_id, address, kind, status, display_name, text_signature, version, modseq, quota_bytes, used_bytes, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, $5, 'active', $6, '', 1, 1, $7, 0, $8, $9)",
                )
                .bind(&mailbox_id)
                .bind(&req.workspace_id)
                .bind(&domain_id)
                .bind(&address)
                .bind(kind_str)
                .bind(&display_name)
                .bind(quota_bytes)
                .bind(now)
                .bind(now)
                .execute(&mut *tx)
                .await
                .map_err(map_conflict_err)?;

                for (name, role) in system_folders {
                    let fid = Uuid::new_v4().to_string();
                    sqlx::query(
                        "INSERT INTO mail_folders (id, workspace_id, mailbox_id, name, role, parent_id, uid_validity, next_uid, total_count, unread_count, created_at)
                         VALUES ($1, $2, $3, $4, $5, NULL, $6, 1, 0, 0, $7)",
                    )
                    .bind(&fid)
                    .bind(&req.workspace_id)
                    .bind(&mailbox_id)
                    .bind(name)
                    .bind(role)
                    .bind(uid_validity)
                    .bind(now)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                }
                tx.commit().await.map_err(db_err)?;
            }
        }

        self.get_mailbox_by_id(&req.workspace_id, &mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::Internal, "Created mailbox not found."))
    }

    pub async fn get_mailbox_by_address(
        &self,
        workspace_id: &str,
        address: &str,
    ) -> Result<Option<MailboxRecord>, MailError> {
        let addr = address.trim().to_ascii_lowercase();
        let sql_sqlite = "SELECT id, workspace_id, domain_id, address, kind, status, display_name, text_signature, version, modseq, quota_bytes, used_bytes, created_at, updated_at
                          FROM mail_mailboxes WHERE workspace_id = $1 AND address = $2 AND status = 'active'";
        let sql_pg = "SELECT id, workspace_id, domain_id, address, kind, status, display_name, text_signature, version::BIGINT AS version, modseq, quota_bytes, used_bytes, created_at, updated_at
                      FROM mail_mailboxes WHERE workspace_id = $1 AND address = $2 AND status = 'active'";
        match &self.db {
            DbPool::Sqlite(pool) => {
                let row = sqlx::query(sql_sqlite)
                    .bind(workspace_id)
                    .bind(&addr)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                row.as_ref().map(decode_mailbox_row).transpose()
            }
            DbPool::Postgres(pool) => {
                let row = sqlx::query(sql_pg)
                    .bind(workspace_id)
                    .bind(&addr)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                row.as_ref().map(decode_mailbox_row_pg).transpose()
            }
        }
    }

    pub async fn get_mailbox_by_id(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
    ) -> Result<Option<MailboxRecord>, MailError> {
        let sql_sqlite = "SELECT id, workspace_id, domain_id, address, kind, status, display_name, text_signature, version, modseq, quota_bytes, used_bytes, created_at, updated_at
                          FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2";
        let sql_pg = "SELECT id, workspace_id, domain_id, address, kind, status, display_name, text_signature, version::BIGINT AS version, modseq, quota_bytes, used_bytes, created_at, updated_at
                      FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2";
        match &self.db {
            DbPool::Sqlite(pool) => {
                let row = sqlx::query(sql_sqlite)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                row.as_ref().map(decode_mailbox_row).transpose()
            }
            DbPool::Postgres(pool) => {
                let row = sqlx::query(sql_pg)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                row.as_ref().map(decode_mailbox_row_pg).transpose()
            }
        }
    }

    pub async fn list_mailboxes(
        &self,
        workspace_id: &str,
        address: Option<&str>,
        kind: Option<MailboxKind>,
    ) -> Result<Vec<MailboxRecord>, MailError> {
        let addr_opt = address.map(|a| a.trim().to_ascii_lowercase());
        let kind_opt = kind.map(|k| mailbox_kind_to_str(k).to_string());

        let sql_sqlite = "SELECT id, workspace_id, domain_id, address, kind, status, display_name, text_signature, version, modseq, quota_bytes, used_bytes, created_at, updated_at
                          FROM mail_mailboxes
                          WHERE workspace_id = $1
                            AND ($2 IS NULL OR address = $2)
                            AND ($3 IS NULL OR kind = $3)
                          ORDER BY created_at ASC, address ASC";
        let sql_pg = "SELECT id, workspace_id, domain_id, address, kind, status, display_name, text_signature, version::BIGINT AS version, modseq, quota_bytes, used_bytes, created_at, updated_at
                      FROM mail_mailboxes
                      WHERE workspace_id = $1
                        AND ($2::TEXT IS NULL OR address = $2)
                        AND ($3::TEXT IS NULL OR kind = $3)
                      ORDER BY created_at ASC, address ASC";
        match &self.db {
            DbPool::Sqlite(pool) => {
                let rows = sqlx::query(sql_sqlite)
                    .bind(workspace_id)
                    .bind(&addr_opt)
                    .bind(&kind_opt)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                rows.iter().map(decode_mailbox_row).collect()
            }
            DbPool::Postgres(pool) => {
                let rows = sqlx::query(sql_pg)
                    .bind(workspace_id)
                    .bind(&addr_opt)
                    .bind(&kind_opt)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                rows.iter().map(decode_mailbox_row_pg).collect()
            }
        }
    }

    pub async fn patch_mailbox(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        req: &PatchMailboxRequest,
    ) -> Result<MailboxRecord, MailError> {
        let current = self
            .get_mailbox_by_id(workspace_id, mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))?;
        if let Some(expected) = req.version {
            if current.version != expected {
                return Err(MailError::new(
                    ErrorCode::Conflict,
                    "Mailbox version mismatch.",
                ));
            }
        }

        let new_status = req.status.unwrap_or(current.status);
        let new_display = req
            .display_name
            .clone()
            .unwrap_or_else(|| current.display_name.clone());
        let new_sig = req
            .text_signature
            .clone()
            .unwrap_or_else(|| current.text_signature.clone());
        let new_quota = req.quota_bytes.unwrap_or(current.quota_bytes);
        let now = Self::now_ms();

        let sql = "UPDATE mail_mailboxes
                   SET status = $1, display_name = $2, text_signature = $3, quota_bytes = $4,
                       version = version + 1, modseq = modseq + 1, updated_at = $5
                   WHERE workspace_id = $6 AND id = $7 AND version = $8";
        let affected = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query(sql)
                .bind(mailbox_status_to_str(new_status))
                .bind(&new_display)
                .bind(&new_sig)
                .bind(new_quota)
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(current.version)
                .execute(pool)
                .await
                .map_err(map_conflict_err)?
                .rows_affected(),
            DbPool::Postgres(pool) => sqlx::query(sql)
                .bind(mailbox_status_to_str(new_status))
                .bind(&new_display)
                .bind(&new_sig)
                .bind(new_quota)
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .bind(current.version as i32)
                .execute(pool)
                .await
                .map_err(map_conflict_err)?
                .rows_affected(),
        };
        if affected == 0 {
            return Err(MailError::new(
                ErrorCode::Conflict,
                "Mailbox was modified concurrently.",
            ));
        }
        self.get_mailbox_by_id(workspace_id, mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::Internal, "Updated mailbox missing."))
    }

    pub async fn delete_mailbox(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        hard: bool,
    ) -> Result<(), MailError> {
        if !hard {
            let now = Self::now_ms();
            let affected = match &self.db {
                DbPool::Sqlite(pool) => sqlx::query(
                    "UPDATE mail_mailboxes SET status = 'disabled', version = version + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .execute(pool)
                .await
                .map_err(db_err)?
                .rows_affected(),
                DbPool::Postgres(pool) => sqlx::query(
                    "UPDATE mail_mailboxes SET status = 'disabled', version = version + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3",
                )
                .bind(now)
                .bind(workspace_id)
                .bind(mailbox_id)
                .execute(pool)
                .await
                .map_err(db_err)?
                .rows_affected(),
            };
            if affected == 0 {
                return Err(MailError::new(ErrorCode::NotFound, "Mailbox not found."));
            }
            return Ok(());
        }

        // Collect all referenced blobs before cascade-deleting the mailbox.
        let mut blob_keys: Vec<String> = match &self.db {
            DbPool::Sqlite(pool) => sqlx::query_scalar(
                "SELECT raw_blob_key FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2
                 UNION ALL
                 SELECT blob_key FROM mail_attachments WHERE workspace_id = $1 AND mailbox_id = $2",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
            DbPool::Postgres(pool) => sqlx::query_scalar(
                "SELECT raw_blob_key FROM mail_messages WHERE workspace_id = $1 AND mailbox_id = $2
                 UNION ALL
                 SELECT blob_key FROM mail_attachments WHERE workspace_id = $1 AND mailbox_id = $2",
            )
            .bind(workspace_id)
            .bind(mailbox_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?,
        };

        let affected = match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query("DELETE FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2")
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?
                    .rows_affected()
            }
            DbPool::Postgres(pool) => {
                sqlx::query("DELETE FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2")
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .execute(pool)
                    .await
                    .map_err(db_err)?
                    .rows_affected()
            }
        };
        if affected == 0 {
            return Err(MailError::new(ErrorCode::NotFound, "Mailbox not found."));
        }
        if !blob_keys.is_empty() {
            let now = Self::now_ms();
            blob_keys.shrink_to_fit();
            self.release_blob_refs(&blob_keys, now).await?;
        }
        Ok(())
    }

    pub async fn check_retained_access(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
    ) -> Result<RetainedAccessResponse, MailError> {
        let mbx = self
            .get_mailbox_by_id(workspace_id, mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Mailbox not found."))?;
        let readable = matches!(mbx.status, MailboxStatus::Active | MailboxStatus::Retained);
        Ok(RetainedAccessResponse {
            mailbox_id: mbx.id,
            address: mbx.address,
            status: mbx.status,
            readable,
        })
    }

    pub async fn list_folders(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
    ) -> Result<Vec<FolderRecord>, MailError> {
        let sql_sqlite = "SELECT id, workspace_id, mailbox_id, name, role, parent_id, uid_validity, next_uid, total_count, unread_count
                          FROM mail_folders WHERE workspace_id = $1 AND mailbox_id = $2 ORDER BY role IS NULL ASC, name ASC";
        let sql_pg = "SELECT id, workspace_id, mailbox_id, name, role, parent_id, uid_validity::BIGINT AS uid_validity, next_uid::BIGINT AS next_uid, total_count::BIGINT AS total_count, unread_count::BIGINT AS unread_count
                      FROM mail_folders WHERE workspace_id = $1 AND mailbox_id = $2 ORDER BY role IS NULL ASC, name ASC";
        let (mut folders, draft_count): (Vec<FolderRecord>, i64) = match &self.db {
            DbPool::Sqlite(pool) => {
                let rows = sqlx::query(sql_sqlite)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                let drafts: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(pool)
                .await
                .map_err(db_err)?;
                (rows.iter().map(decode_folder_row).collect(), drafts)
            }
            DbPool::Postgres(pool) => {
                let rows = sqlx::query(sql_pg)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .fetch_all(pool)
                    .await
                    .map_err(db_err)?;
                let drafts: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*)::BIGINT FROM mail_drafts WHERE workspace_id = $1 AND mailbox_id = $2",
                )
                .bind(workspace_id)
                .bind(mailbox_id)
                .fetch_one(pool)
                .await
                .map_err(db_err)?;
                (rows.iter().map(decode_folder_row_pg).collect(), drafts)
            }
        };
        if draft_count > 0 {
            for f in &mut folders {
                if f.role == Some(FolderRole::Drafts) {
                    f.total_count += draft_count;
                }
            }
        }
        Ok(folders)
    }

    pub async fn get_folder_by_role(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        role: FolderRole,
    ) -> Result<Option<FolderRecord>, MailError> {
        let role_str = folder_role_to_str(role);
        let sql_sqlite = "SELECT id, workspace_id, mailbox_id, name, role, parent_id, uid_validity, next_uid, total_count, unread_count
                          FROM mail_folders WHERE workspace_id = $1 AND mailbox_id = $2 AND role = $3";
        let sql_pg = "SELECT id, workspace_id, mailbox_id, name, role, parent_id, uid_validity::BIGINT AS uid_validity, next_uid::BIGINT AS next_uid, total_count::BIGINT AS total_count, unread_count::BIGINT AS unread_count
                      FROM mail_folders WHERE workspace_id = $1 AND mailbox_id = $2 AND role = $3";
        match &self.db {
            DbPool::Sqlite(pool) => {
                let row = sqlx::query(sql_sqlite)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(role_str)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                Ok(row.as_ref().map(decode_folder_row))
            }
            DbPool::Postgres(pool) => {
                let row = sqlx::query(sql_pg)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(role_str)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                Ok(row.as_ref().map(decode_folder_row_pg))
            }
        }
    }

    pub async fn get_folder_by_id(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        folder_id: &str,
    ) -> Result<Option<FolderRecord>, MailError> {
        let sql_sqlite = "SELECT id, workspace_id, mailbox_id, name, role, parent_id, uid_validity, next_uid, total_count, unread_count
                          FROM mail_folders WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3";
        let sql_pg = "SELECT id, workspace_id, mailbox_id, name, role, parent_id, uid_validity::BIGINT AS uid_validity, next_uid::BIGINT AS next_uid, total_count::BIGINT AS total_count, unread_count::BIGINT AS unread_count
                      FROM mail_folders WHERE workspace_id = $1 AND mailbox_id = $2 AND id = $3";
        match &self.db {
            DbPool::Sqlite(pool) => {
                let row = sqlx::query(sql_sqlite)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(folder_id)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                Ok(row.as_ref().map(decode_folder_row))
            }
            DbPool::Postgres(pool) => {
                let row = sqlx::query(sql_pg)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(folder_id)
                    .fetch_optional(pool)
                    .await
                    .map_err(db_err)?;
                Ok(row.as_ref().map(decode_folder_row_pg))
            }
        }
    }

    pub async fn create_label_folder(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        req: &CreateFolderRequest,
    ) -> Result<FolderRecord, MailError> {
        let name = req.name.trim();
        if name.is_empty() {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Folder/label name must be non-empty.",
            ));
        }
        let existing = self.list_folders(workspace_id, mailbox_id).await?;
        if existing.iter().any(|f| f.name.eq_ignore_ascii_case(name)) {
            return Err(MailError::new(
                ErrorCode::Conflict,
                format!("Folder or label '{name}' already exists."),
            ));
        }

        let id = Uuid::new_v4().to_string();
        let now = Self::now_ms();
        // A name can be reused within a second, even after the old row was
        // deleted. Reserve a generation on the durable mailbox clock, above
        // the legacy timestamp range. Roll the reservation back on failure.
        let floor = (now / 1000).max(existing.iter().map(|f| f.uid_validity).max().unwrap_or(0));
        let reserve = "UPDATE mail_mailboxes
                       SET modseq = CASE WHEN modseq > $1 THEN modseq ELSE $1 END + 1, updated_at = $2
                       WHERE workspace_id = $3 AND id = $4 RETURNING modseq";
        let role_str = req.role.map(|r| folder_role_to_str(r).to_string());

        let sql = "INSERT INTO mail_folders (id, workspace_id, mailbox_id, name, role, parent_id, uid_validity, next_uid, total_count, unread_count, created_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 0, 0, $8)";
        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                let generation: i64 = sqlx::query_scalar(reserve)
                    .bind(floor)
                    .bind(now)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(db_err)?;
                let uid_validity = folder_uid_validity(generation);
                sqlx::query(sql)
                    .bind(&id)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(name)
                    .bind(&role_str)
                    .bind(&req.parent_id)
                    .bind(uid_validity as i64)
                    .bind(now)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_conflict_err)?;
                tx.commit().await.map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                let generation: i64 = sqlx::query_scalar(reserve)
                    .bind(floor)
                    .bind(now)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(db_err)?;
                let uid_validity = folder_uid_validity(generation);
                sqlx::query(sql)
                    .bind(&id)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(name)
                    .bind(&role_str)
                    .bind(&req.parent_id)
                    .bind(uid_validity)
                    .bind(now)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_conflict_err)?;
                tx.commit().await.map_err(db_err)?;
            }
        }

        self.get_folder_by_id(workspace_id, mailbox_id, &id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::Internal, "Created folder missing."))
    }

    pub async fn rename_label_folder(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        folder_id: &str,
        req: &RenameFolderRequest,
    ) -> Result<FolderRecord, MailError> {
        let name = req.name.trim();
        if name.is_empty() {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Label name must be non-empty.",
            ));
        }
        let folders = self.list_folders(workspace_id, mailbox_id).await?;
        let target = folders
            .iter()
            .find(|f| f.id == folder_id)
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Label not found."))?;
        if target.role.is_some() {
            return Err(MailError::new(
                ErrorCode::Forbidden,
                "System folders cannot be renamed.",
            ));
        }
        if folders
            .iter()
            .any(|f| f.id != folder_id && f.name.eq_ignore_ascii_case(name))
        {
            return Err(MailError::new(
                ErrorCode::Conflict,
                format!("Folder or label '{name}' already exists."),
            ));
        }

        match &self.db {
            DbPool::Sqlite(pool) => {
                sqlx::query("UPDATE mail_folders SET name = $1 WHERE workspace_id = $2 AND mailbox_id = $3 AND id = $4")
                    .bind(name)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(folder_id)
                    .execute(pool)
                    .await
                    .map_err(map_conflict_err)?;
            }
            DbPool::Postgres(pool) => {
                sqlx::query("UPDATE mail_folders SET name = $1 WHERE workspace_id = $2 AND mailbox_id = $3 AND id = $4")
                    .bind(name)
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(folder_id)
                    .execute(pool)
                    .await
                    .map_err(map_conflict_err)?;
            }
        }
        self.get_folder_by_id(workspace_id, mailbox_id, folder_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::Internal, "Renamed label missing."))
    }

    pub async fn delete_label_folder(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        folder_id: &str,
    ) -> Result<(), MailError> {
        let target = self
            .get_folder_by_id(workspace_id, mailbox_id, folder_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Label not found."))?;
        if target.role.is_some() {
            return Err(MailError::new(
                ErrorCode::Forbidden,
                "System folders cannot be deleted.",
            ));
        }

        // Preserve any message whose only folder was this label by placing it into Archive first.
        let archive = self
            .get_folder_by_role(workspace_id, mailbox_id, FolderRole::Archive)
            .await?
            .ok_or_else(|| {
                MailError::new(ErrorCode::Internal, "Mailbox missing Archive folder.")
            })?;
        let now = Self::now_ms();

        match &self.db {
            DbPool::Sqlite(pool) => {
                let mut tx = begin_sqlite_write(pool).await?;
                let lone_msg_ids: Vec<String> = sqlx::query_scalar(
                    "SELECT mf.message_id FROM mail_message_folders mf
                     WHERE mf.folder_id = $1
                       AND NOT EXISTS (
                         SELECT 1 FROM mail_message_folders other
                         WHERE other.message_id = mf.message_id AND other.folder_id <> $1
                       )",
                )
                .bind(folder_id)
                .fetch_all(&mut *tx)
                .await
                .map_err(db_err)?;

                for msg_id in lone_msg_ids {
                    let next_uid: i64 = sqlx::query_scalar(
                        "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                    )
                    .bind(&archive.id)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    sqlx::query(
                        "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(&archive.id)
                    .bind(&msg_id)
                    .bind(next_uid)
                    .bind(now)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                }

                sqlx::query("DELETE FROM mail_folders WHERE id = $1 AND role IS NULL")
                    .bind(folder_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                recompute_folder_counts_sqlite(&mut tx, &archive.id).await?;
                tx.commit().await.map_err(db_err)?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.map_err(db_err)?;
                let lone_msg_ids: Vec<String> = sqlx::query_scalar(
                    "SELECT mf.message_id FROM mail_message_folders mf
                     WHERE mf.folder_id = $1
                       AND NOT EXISTS (
                         SELECT 1 FROM mail_message_folders other
                         WHERE other.message_id = mf.message_id AND other.folder_id <> $1
                       )",
                )
                .bind(folder_id)
                .fetch_all(&mut *tx)
                .await
                .map_err(db_err)?;

                for msg_id in lone_msg_ids {
                    let next_uid: i32 = sqlx::query_scalar(
                        "UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1",
                    )
                    .bind(&archive.id)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(db_err)?;
                    sqlx::query(
                        "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
                    )
                    .bind(workspace_id)
                    .bind(mailbox_id)
                    .bind(&archive.id)
                    .bind(&msg_id)
                    .bind(next_uid)
                    .bind(now)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                }

                sqlx::query("DELETE FROM mail_folders WHERE id = $1 AND role IS NULL")
                    .bind(folder_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_err)?;
                recompute_folder_counts_pg(&mut tx, &archive.id).await?;
                tx.commit().await.map_err(db_err)?;
            }
        }
        Ok(())
    }
}

// -----------------------------------------------------------------------------
// Helpers & Row Decoders
// -----------------------------------------------------------------------------

pub(crate) fn db_err(e: sqlx::Error) -> MailError {
    MailError::new(ErrorCode::Internal, format!("Database error: {e}"))
}

pub(crate) fn map_conflict_err(e: sqlx::Error) -> MailError {
    let msg = e.to_string();
    if msg.contains("UNIQUE constraint")
        || msg.contains("duplicate key value")
        || msg.contains("23505")
    {
        MailError::new(
            ErrorCode::Conflict,
            format!("Resource already exists: {msg}"),
        )
    } else {
        db_err(e)
    }
}

pub(crate) fn mailbox_kind_to_str(k: MailboxKind) -> &'static str {
    match k {
        MailboxKind::Personal => "personal",
        MailboxKind::Shared => "shared",
        MailboxKind::OrgSender => "org_sender",
    }
}

pub(crate) fn str_to_mailbox_kind(s: &str) -> Result<MailboxKind, MailError> {
    match s {
        "personal" => Ok(MailboxKind::Personal),
        "shared" => Ok(MailboxKind::Shared),
        "org_sender" => Ok(MailboxKind::OrgSender),
        other => Err(MailError::new(
            ErrorCode::Internal,
            format!("Unknown mailbox kind: {other}"),
        )),
    }
}

pub(crate) fn mailbox_status_to_str(s: MailboxStatus) -> &'static str {
    match s {
        MailboxStatus::Active => "active",
        MailboxStatus::Retained => "retained",
        MailboxStatus::Disabled => "disabled",
    }
}

pub(crate) fn str_to_mailbox_status(s: &str) -> Result<MailboxStatus, MailError> {
    match s {
        "active" => Ok(MailboxStatus::Active),
        "retained" => Ok(MailboxStatus::Retained),
        "disabled" => Ok(MailboxStatus::Disabled),
        other => Err(MailError::new(
            ErrorCode::Internal,
            format!("Unknown mailbox status: {other}"),
        )),
    }
}

pub(crate) fn folder_role_to_str(r: FolderRole) -> &'static str {
    match r {
        FolderRole::Inbox => "inbox",
        FolderRole::Sent => "sent",
        FolderRole::Drafts => "drafts",
        FolderRole::Archive => "archive",
        FolderRole::Spam => "spam",
        FolderRole::Trash => "trash",
    }
}

pub(crate) fn str_to_folder_role(s: &str) -> Option<FolderRole> {
    match s {
        "inbox" => Some(FolderRole::Inbox),
        "sent" => Some(FolderRole::Sent),
        "drafts" => Some(FolderRole::Drafts),
        "archive" => Some(FolderRole::Archive),
        "spam" | "junk" => Some(FolderRole::Spam),
        "trash" => Some(FolderRole::Trash),
        _ => None,
    }
}

fn decode_domain_row_sqlite(row: &sqlx::sqlite::SqliteRow) -> DomainRecord {
    DomainRecord {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        domain: row.get("domain"),
        verified: row.get::<i64, _>("verified") != 0,
        dkim_selector: row.get("dkim_selector"),
        dkim_alg: row.get("dkim_alg"),
        dkim_public_key: row.get("dkim_public_key"),
        dkim_next_selector: row.get("dkim_next_selector"),
        dkim_next_public_key: row.get("dkim_next_public_key"),
        outbound_mode: row.get("outbound_mode"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn decode_domain_row_pg(row: &sqlx::postgres::PgRow) -> DomainRecord {
    DomainRecord {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        domain: row.get("domain"),
        verified: row.get::<i64, _>("verified") != 0,
        dkim_selector: row.get("dkim_selector"),
        dkim_alg: row.get("dkim_alg"),
        dkim_public_key: row.get("dkim_public_key"),
        dkim_next_selector: row.get("dkim_next_selector"),
        dkim_next_public_key: row.get("dkim_next_public_key"),
        outbound_mode: row.get("outbound_mode"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn decode_mailbox_row(row: &sqlx::sqlite::SqliteRow) -> Result<MailboxRecord, MailError> {
    Ok(MailboxRecord {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        domain_id: row.get("domain_id"),
        address: row.get("address"),
        kind: str_to_mailbox_kind(row.get("kind"))?,
        status: str_to_mailbox_status(row.get("status"))?,
        display_name: row.get("display_name"),
        text_signature: row.get("text_signature"),
        version: row.get("version"),
        modseq: row.get("modseq"),
        quota_bytes: row.get("quota_bytes"),
        used_bytes: row.get("used_bytes"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

fn decode_mailbox_row_pg(row: &sqlx::postgres::PgRow) -> Result<MailboxRecord, MailError> {
    Ok(MailboxRecord {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        domain_id: row.get("domain_id"),
        address: row.get("address"),
        kind: str_to_mailbox_kind(row.get("kind"))?,
        status: str_to_mailbox_status(row.get("status"))?,
        display_name: row.get("display_name"),
        text_signature: row.get("text_signature"),
        version: row.get("version"),
        modseq: row.get("modseq"),
        quota_bytes: row.get("quota_bytes"),
        used_bytes: row.get("used_bytes"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

// Both databases use positive, signed 32-bit folder generations.
fn folder_uid_validity(generation: i64) -> i32 {
    ((generation - 1) % i64::from(i32::MAX) + 1) as i32
}

pub(crate) fn decode_folder_row(row: &sqlx::sqlite::SqliteRow) -> FolderRecord {
    let role_opt: Option<String> = row.get("role");
    FolderRecord {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        mailbox_id: row.get("mailbox_id"),
        name: row.get("name"),
        role: role_opt.as_deref().and_then(str_to_folder_role),
        parent_id: row.get("parent_id"),
        uid_validity: row.get("uid_validity"),
        next_uid: row.get("next_uid"),
        total_count: row.get("total_count"),
        unread_count: row.get("unread_count"),
    }
}

pub(crate) fn decode_folder_row_pg(row: &sqlx::postgres::PgRow) -> FolderRecord {
    let role_opt: Option<String> = row.get("role");
    FolderRecord {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        mailbox_id: row.get("mailbox_id"),
        name: row.get("name"),
        role: role_opt.as_deref().and_then(str_to_folder_role),
        parent_id: row.get("parent_id"),
        uid_validity: row.get("uid_validity"),
        next_uid: row.get("next_uid"),
        total_count: row.get("total_count"),
        unread_count: row.get("unread_count"),
    }
}

pub(crate) fn decode_mailbox_meta(raw: Option<&str>) -> Result<MailboxJsonMeta, MailError> {
    match raw {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s).map_err(|e| {
            MailError::new(
                ErrorCode::Internal,
                format!("Corrupt mailbox vacation_json: {e}"),
            )
        }),
        _ => Ok(MailboxJsonMeta::default()),
    }
}

pub(crate) fn is_sqlite_busy(e: &sqlx::Error) -> bool {
    let msg = e.to_string();
    msg.contains("database is locked")
        || msg.contains("SQLITE_BUSY")
        || msg.contains("(code: 5)")
        || msg.contains("(code: 517)")
}

/// Reserve the writer before reading a send ID or folder membership. A deferred
/// transaction cannot upgrade a stale WAL snapshot after another writer commits.
/// Keep SQLx's rollback-on-drop guard on early returns and cancelled commands.
async fn begin_sqlite_write(
    pool: &sqlx::SqlitePool,
) -> Result<sqlx::Transaction<'static, sqlx::Sqlite>, MailError> {
    pool.begin_with("BEGIN IMMEDIATE").await.map_err(db_err)
}

pub(crate) async fn acquire_sqlite_immediate(
    pool: &sqlx::SqlitePool,
) -> Result<sqlx::pool::PoolConnection<sqlx::Sqlite>, MailError> {
    let mut backoff_ms = 5u64;
    for attempt in 0..25 {
        let mut conn = pool.acquire().await.map_err(db_err)?;
        match sqlx::query("BEGIN IMMEDIATE").execute(&mut *conn).await {
            Ok(_) => return Ok(conn),
            Err(e) if is_sqlite_busy(&e) && attempt < 24 => {
                drop(conn);
                tokio::time::sleep(std::time::Duration::from_millis(backoff_ms)).await;
                backoff_ms = (backoff_ms * 2).min(100);
            }
            Err(e) => return Err(db_err(e)),
        }
    }
    Err(MailError::new(
        ErrorCode::Internal,
        "Database error: SQLite busy timeout acquiring immediate transaction.",
    ))
}

pub(crate) async fn exec_sqlite_with_retry<F, Fut>(mut op: F) -> Result<(), MailError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(), sqlx::Error>>,
{
    let mut backoff_ms = 5u64;
    for attempt in 0..25 {
        match op().await {
            Ok(()) => return Ok(()),
            Err(e) if is_sqlite_busy(&e) && attempt < 24 => {
                tokio::time::sleep(std::time::Duration::from_millis(backoff_ms)).await;
                backoff_ms = (backoff_ms * 2).min(100);
            }
            Err(e) => return Err(db_err(e)),
        }
    }
    Err(MailError::new(
        ErrorCode::Internal,
        "Database error: SQLite busy timeout.",
    ))
}

pub(crate) async fn recompute_folder_counts_sqlite(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    folder_id: &str,
) -> Result<(), MailError> {
    sqlx::query(
        "UPDATE mail_folders SET
           total_count = (SELECT COUNT(*) FROM mail_message_folders mf WHERE mf.folder_id = mail_folders.id),
           unread_count = (SELECT COUNT(*) FROM mail_message_folders mf JOIN mail_messages m ON m.id = mf.message_id WHERE mf.folder_id = mail_folders.id AND m.is_seen = 0)
         WHERE id = $1",
    )
    .bind(folder_id)
    .execute(&mut **tx)
    .await
    .map_err(db_err)?;
    Ok(())
}

pub(crate) async fn recompute_folder_counts_pg(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    folder_id: &str,
) -> Result<(), MailError> {
    sqlx::query(
        "UPDATE mail_folders SET
           total_count = (SELECT COUNT(*)::INTEGER FROM mail_message_folders mf WHERE mf.folder_id = mail_folders.id),
           unread_count = (SELECT COUNT(*)::INTEGER FROM mail_message_folders mf JOIN mail_messages m ON m.id = mf.message_id WHERE mf.folder_id = mail_folders.id AND m.is_seen = 0)
         WHERE id = $1",
    )
    .bind(folder_id)
    .execute(&mut **tx)
    .await
    .map_err(db_err)?;
    Ok(())
}
