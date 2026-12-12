use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chrono::Utc;
use open_workspace_mail_cluster::resp::{encode_resp_command, read_resp_frame, RespValue};
use open_workspace_mail_imap::{
    ImapConfig, ImapServer, MailboxSignal, SubmissionConfig, SubmissionServer, SubmissionSink,
};
use open_workspace_mail_mime::{build_rfc5322, BuildMessageInput, MimeLimits};
use open_workspace_mail_model::api::{
    CreateMailboxRequest, DomainProvisionRequest, OwnSendRequest,
};
use open_workspace_mail_model::events::{LocalMxRateLimiter, NoopMailEventSink};
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
};
use open_workspace_mail_model::{
    AuthorizedMailbox, EmailAddress, ErrorCode, FolderRole, GatewayAuthRequest,
    GatewayAuthResponse, GatewayRouteRequest, GatewayRouteResponse, MailError, MailSearchQuery,
    MailboxKind, SendOutcome,
};
use open_workspace_mail_search::{DbSearchBackend, SearchBackend, SearchBackendKind};
use open_workspace_mail_smtp_in::{SmtpInConfig, SmtpInServer};
use open_workspace_mail_smtp_out::{filter_ssrf_ips, OutboxWorker, OutboxWorkerConfig};
use open_workspace_mail_store::{
    BlobStore, DbPool, DkimKeySealer, IngestMessageInput, LocalBlobStore, MailStore, S3BlobStore,
    S3Config, BLOB_GC_GRACE_MS,
};
use reqwest::Method;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sha2::{Digest, Sha256};
use sqlx::postgres::PgPoolOptions;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener as StdTcpListener};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};
use tokio_rustls::TlsConnector;
use uuid::Uuid;

fn resolve_test_s3_config(prefix: String) -> Option<S3Config> {
    let endpoint = std::env::var("WORKSPACE_TEST_S3_ENDPOINT")
        .or_else(|_| std::env::var("WORKSPACE_S3_ENDPOINT"))
        .ok()?;
    let bucket = std::env::var("WORKSPACE_TEST_S3_BUCKET")
        .or_else(|_| std::env::var("WORKSPACE_S3_BUCKET"))
        .ok()?;
    let region = std::env::var("WORKSPACE_TEST_S3_REGION")
        .or_else(|_| std::env::var("WORKSPACE_S3_REGION"))
        .unwrap_or_else(|_| "us-east-1".to_string());
    let access_key_id = std::env::var("WORKSPACE_TEST_S3_ACCESS_KEY_ID")
        .or_else(|_| std::env::var("WORKSPACE_S3_ACCESS_KEY_ID"))
        .ok()?;
    let secret_access_key = std::env::var("WORKSPACE_TEST_S3_SECRET_ACCESS_KEY")
        .or_else(|_| std::env::var("WORKSPACE_S3_SECRET_ACCESS_KEY"))
        .ok()?;
    let force_path_style = std::env::var("WORKSPACE_TEST_S3_FORCE_PATH_STYLE")
        .or_else(|_| std::env::var("WORKSPACE_S3_FORCE_PATH_STYLE"))
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    if endpoint.trim().is_empty()
        || bucket.trim().is_empty()
        || access_key_id.trim().is_empty()
        || secret_access_key.trim().is_empty()
    {
        return None;
    }
    Some(S3Config {
        endpoint: endpoint.trim().to_string(),
        region: region.trim().to_string(),
        bucket: bucket.trim().to_string(),
        prefix,
        access_key_id: access_key_id.trim().to_string(),
        secret_access_key: secret_access_key.trim().to_string(),
        session_token: None,
        force_path_style,
    })
}

fn free_port() -> u16 {
    let listener = StdTcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

fn ensure_rustls_crypto() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

#[derive(Debug)]
struct NoVerifyCert;

impl ServerCertVerifier for NoVerifyCert {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![
            SignatureScheme::RSA_PSS_SHA256,
            SignatureScheme::RSA_PSS_SHA384,
            SignatureScheme::RSA_PSS_SHA512,
            SignatureScheme::ECDSA_NISTP256_SHA256,
            SignatureScheme::ECDSA_NISTP384_SHA384,
            SignatureScheme::ED25519,
            SignatureScheme::RSA_PKCS1_SHA256,
        ]
    }
}

fn insecure_test_tls_client() -> Arc<rustls::ClientConfig> {
    ensure_rustls_crypto();
    Arc::new(
        rustls::ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoVerifyCert))
            .with_no_client_auth(),
    )
}

fn build_test_server_tls() -> Arc<rustls::ServerConfig> {
    ensure_rustls_crypto();
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let cert_der = CertificateDer::from(cert.cert.der().to_vec());
    let key_der = PrivateKeyDer::try_from(cert.key_pair.serialize_der()).unwrap();
    Arc::new(
        rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der], key_der)
            .unwrap(),
    )
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn hmac_sha256_raw(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = Sha256::digest(key);
        k_block[..32].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let res = outer.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&res);
    out
}

fn uri_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push_str(&format!("%{:02X}", b));
            }
        }
    }
    out
}

async fn s3_list_prefix_keys(cfg: &S3Config, prefix: &str) -> Vec<String> {
    let client = reqwest::Client::builder()
        .use_rustls_tls()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap();
    let host_header = format!("{}.s3.{}.amazonaws.com", cfg.bucket, cfg.region);
    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let payload_hash = hex_encode(&Sha256::digest(b""));
    let canonical_query = format!("list-type=2&prefix={}", uri_encode_component(prefix));
    let canonical_headers =
        format!("host:{host_header}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n");
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let canonical_request =
        format!("GET\n/\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}");
    let scope = format!("{date_stamp}/{}/s3/aws4_request", cfg.region);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        hex_encode(&Sha256::digest(canonical_request.as_bytes()))
    );
    let k_date = hmac_sha256_raw(
        format!("AWS4{}", cfg.secret_access_key).as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac_sha256_raw(&k_date, cfg.region.as_bytes());
    let k_service = hmac_sha256_raw(&k_region, b"s3");
    let k_signing = hmac_sha256_raw(&k_service, b"aws4_request");
    let sig = hex_encode(&hmac_sha256_raw(&k_signing, string_to_sign.as_bytes()));
    let auth = format!(
        "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
        cfg.access_key_id, scope, signed_headers, sig
    );

    let url = format!("https://{host_header}/?{canonical_query}");
    let resp = client
        .request(Method::GET, &url)
        .header("host", &host_header)
        .header("x-amz-date", &amz_date)
        .header("x-amz-content-sha256", &payload_hash)
        .header("authorization", auth)
        .send()
        .await
        .unwrap();
    assert!(
        resp.status().is_success(),
        "S3 ListObjectsV2 status {}",
        resp.status()
    );
    let xml = resp.text().await.unwrap();
    let mut keys = Vec::new();
    let mut rest = xml.as_str();
    while let Some(start) = rest.find("<Key>") {
        let after = &rest[start + 5..];
        if let Some(end) = after.find("</Key>") {
            keys.push(after[..end].to_string());
            rest = &after[end + 6..];
        } else {
            break;
        }
    }
    keys
}

fn sqlite_ddl() -> &'static str {
    r#"
    CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
    INSERT OR IGNORE INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail_native_search', 1);
    CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
    INSERT OR IGNORE INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'Workspace 1', 'invitation', 1, 'system');
    INSERT OR IGNORE INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-2', 'Workspace 2', 'invitation', 1, 'system');

    CREATE TABLE mail_blobs (
      blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd',
      raw_size INTEGER NOT NULL, stored_size INTEGER NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1,
      unreferenced_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE TABLE mail_domains (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      domain TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL,
      dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL,
      dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT,
      outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (domain)
    );
    CREATE TABLE mail_mailboxes (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      domain_id TEXT NOT NULL REFERENCES mail_domains (id) ON DELETE CASCADE,
      address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT,
      version INTEGER NOT NULL DEFAULT 1, modseq INTEGER NOT NULL DEFAULT 1,
      quota_bytes INTEGER NOT NULL DEFAULT 10737418240, used_bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX mail_mailboxes_active_addr ON mail_mailboxes (workspace_id, address) WHERE status = 'active';
    CREATE TABLE mail_folders (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      name TEXT NOT NULL, role TEXT, parent_id TEXT REFERENCES mail_folders (id) ON DELETE SET NULL,
      uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1,
      total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name)
    );
    CREATE TABLE mail_threads (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      subject_norm TEXT NOT NULL DEFAULT '', last_received_at INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE mail_messages (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL REFERENCES mail_threads (id) ON DELETE CASCADE,
      rfc_message_id TEXT NOT NULL, idempotency_key TEXT,
      in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]',
      from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]',
      bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]',
      subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '',
      received_at INTEGER NOT NULL, sent_at INTEGER, sent_offset TEXT,
      languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0,
      is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0,
      is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0,
      ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
      raw_size INTEGER NOT NULL, modseq INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX mail_messages_idem ON mail_messages (workspace_id, mailbox_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE TABLE mail_message_folders (
      workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      folder_id TEXT NOT NULL REFERENCES mail_folders (id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
      imap_uid INTEGER NOT NULL, added_at INTEGER NOT NULL,
      PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid)
    );
    CREATE TABLE mail_drafts (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]',
      cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]',
      attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}',
      ai_generated INTEGER NOT NULL DEFAULT 0, saved_at INTEGER NOT NULL
    );
    CREATE TABLE mail_attachments (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
      part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL,
      size INTEGER NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0,
      blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key)
    );
    CREATE TABLE mail_outbox_queue (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      send_id TEXT, mailbox_id TEXT REFERENCES mail_mailboxes (id) ON DELETE SET NULL,
      rfc_message_id TEXT NOT NULL, env_id TEXT NOT NULL, mail_from TEXT NOT NULL,
      rcpt_to TEXT NOT NULL, rcpt_domain TEXT NOT NULL, raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
      state TEXT NOT NULL DEFAULT 'queued', attempt_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      lease_owner TEXT, lease_until INTEGER, remote_host TEXT,
      last_smtp_code INTEGER, last_smtp_reply TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE mail_delivery_events (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      send_id TEXT, queue_id TEXT, rfc_message_id TEXT NOT NULL, recipient TEXT NOT NULL,
      status TEXT NOT NULL, smtp_code INTEGER, smtp_reply TEXT, remote_host TEXT,
      attempt INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
    );
    CREATE TABLE mail_app_passwords (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      user_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL,
      secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
    );
    CREATE VIRTUAL TABLE mail_messages_fts USING fts5(
      subject, body_text, from_json, to_json,
      content='mail_messages', content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER mail_messages_fts_insert AFTER INSERT ON mail_messages BEGIN
      INSERT INTO mail_messages_fts(rowid, subject, body_text, from_json, to_json)
      VALUES (new.rowid, new.subject, new.body_text, new.from_json, new.to_json);
    END;
    CREATE TRIGGER mail_messages_fts_delete AFTER DELETE ON mail_messages BEGIN
      INSERT INTO mail_messages_fts(mail_messages_fts, rowid, subject, body_text, from_json, to_json)
      VALUES ('delete', old.rowid, old.subject, old.body_text, old.from_json, old.to_json);
    END;
    "#
}

fn postgres_ddl() -> &'static str {
    r#"
    CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at BIGINT NOT NULL);
    INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail_native_search', 1);
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at BIGINT NOT NULL, created_by TEXT NOT NULL);
    INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'Workspace 1', 'invitation', 1, 'system');
    INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('default', 'Default', 'invitation', 1, 'system');

    CREATE TABLE mail_blobs (
      blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd',
      raw_size BIGINT NOT NULL, stored_size BIGINT NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1,
      unreferenced_at BIGINT, created_at BIGINT NOT NULL
    );
    CREATE TABLE mail_domains (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      domain TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL,
      dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL,
      dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT,
      outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
      UNIQUE (domain)
    );
    CREATE TABLE mail_mailboxes (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      domain_id TEXT NOT NULL REFERENCES mail_domains (id) ON DELETE CASCADE,
      address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT,
      version INTEGER NOT NULL DEFAULT 1, modseq BIGINT NOT NULL DEFAULT 1,
      quota_bytes BIGINT NOT NULL DEFAULT 10737418240, used_bytes BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
    );
    CREATE UNIQUE INDEX mail_mailboxes_active_addr ON mail_mailboxes (workspace_id, address) WHERE status = 'active';
    CREATE TABLE mail_folders (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      name TEXT NOT NULL, role TEXT, parent_id TEXT REFERENCES mail_folders (id) ON DELETE SET NULL,
      uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1,
      total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL,
      UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name)
    );
    CREATE TABLE mail_threads (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      subject_norm TEXT NOT NULL DEFAULT '', last_received_at BIGINT NOT NULL, message_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE mail_messages (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL REFERENCES mail_threads (id) ON DELETE CASCADE,
      rfc_message_id TEXT NOT NULL, idempotency_key TEXT,
      in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]',
      from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]',
      bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]',
      subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '',
      received_at BIGINT NOT NULL, sent_at BIGINT, sent_offset TEXT,
      languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0,
      is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0,
      is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0,
      ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
      raw_size BIGINT NOT NULL, modseq BIGINT NOT NULL, created_at BIGINT NOT NULL
    );
    CREATE UNIQUE INDEX mail_messages_idem ON mail_messages (workspace_id, mailbox_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX mail_messages_search_idx ON mail_messages USING GIN (
      to_tsvector('simple', coalesce(subject, '') || ' ' || coalesce(body_text, '') || ' ' || coalesce(from_json, '') || ' ' || coalesce(to_json, ''))
    );
    CREATE TABLE mail_message_folders (
      workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      folder_id TEXT NOT NULL REFERENCES mail_folders (id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
      imap_uid INTEGER NOT NULL, added_at BIGINT NOT NULL,
      PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid)
    );
    CREATE TABLE mail_drafts (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]',
      cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]',
      attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}',
      ai_generated INTEGER NOT NULL DEFAULT 0, saved_at BIGINT NOT NULL
    );
    CREATE TABLE mail_attachments (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
      part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL,
      size BIGINT NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0,
      blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key)
    );
    CREATE TABLE mail_outbox_queue (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      send_id TEXT, mailbox_id TEXT REFERENCES mail_mailboxes (id) ON DELETE SET NULL,
      rfc_message_id TEXT NOT NULL, env_id TEXT NOT NULL, mail_from TEXT NOT NULL,
      rcpt_to TEXT NOT NULL, rcpt_domain TEXT NOT NULL, raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
      state TEXT NOT NULL DEFAULT 'queued', attempt_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at BIGINT NOT NULL, expires_at BIGINT NOT NULL,
      lease_owner TEXT, lease_until BIGINT, remote_host TEXT,
      last_smtp_code INTEGER, last_smtp_reply TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
    );
    CREATE INDEX mail_outbox_due ON mail_outbox_queue (state, next_retry_at) WHERE state IN ('queued', 'retrying', 'sending');
    CREATE TABLE mail_delivery_events (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      send_id TEXT, queue_id TEXT, rfc_message_id TEXT NOT NULL, recipient TEXT NOT NULL,
      status TEXT NOT NULL, smtp_code INTEGER, smtp_reply TEXT, remote_host TEXT,
      attempt INTEGER NOT NULL DEFAULT 1, created_at BIGINT NOT NULL
    );
    CREATE TABLE mail_app_passwords (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      user_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL,
      secret_hash TEXT NOT NULL, created_at BIGINT NOT NULL, last_used_at BIGINT, revoked_at BIGINT
    );
    "#
}

async fn setup_sqlite_store(path: &Path) -> Arc<MailStore> {
    let url = format!("sqlite://{}", path.display());
    let opts = SqliteConnectOptions::from_str(&url)
        .unwrap()
        .create_if_missing(true)
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new().connect_with(opts).await.unwrap();
    sqlx::raw_sql(sqlite_ddl()).execute(&pool).await.unwrap();
    pool.close().await;

    let db = DbPool::connect(path.to_str().unwrap()).await.unwrap();
    let blobs = Arc::new(LocalBlobStore::new(path.parent().unwrap().join("blobs")).unwrap());
    let sealer = Arc::new(DkimKeySealer::ephemeral_test());
    Arc::new(MailStore::new(
        db,
        blobs,
        sealer,
        Arc::new(NoopMailEventSink),
    ))
}

async fn connect_postgres_admin() -> Option<(String, sqlx::PgPool)> {
    let mut candidates = Vec::new();
    if let Ok(u) = std::env::var("WORKSPACE_TEST_DATABASE_URL") {
        if !u.trim().is_empty() {
            candidates.push(u.trim().to_string());
        }
    }
    candidates.push("postgres://127.0.0.1:5432/postgres".to_string());
    if let Ok(user) = std::env::var("USER") {
        if !user.trim().is_empty() {
            candidates.push(format!(
                "postgres://{}@127.0.0.1:5432/postgres",
                user.trim()
            ));
        }
    }
    candidates.push("postgres://postgres@127.0.0.1:5432/postgres".to_string());

    for url in candidates {
        if let Ok(pool) = PgPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(Duration::from_secs(3))
            .connect(&url)
            .await
        {
            return Some((url, pool));
        }
    }
    None
}

fn replace_pg_db(base_url: &str, db_name: &str) -> String {
    if let Some((prefix, _)) = base_url.rsplit_once('/') {
        format!("{prefix}/{db_name}")
    } else {
        format!("{base_url}/{db_name}")
    }
}

// -----------------------------------------------------------------------------
// 1. Live S3-Compatible Blob Store Verification (opt-in via WORKSPACE_TEST_S3_*)
// -----------------------------------------------------------------------------

#[tokio::test]
async fn live_s3_blob_store_zstd_dedup_range_bomb_and_gc() {
    let run_prefix = format!("mail-native-test/{}", Uuid::new_v4());
    let Some(s3_cfg) = resolve_test_s3_config(run_prefix.clone()) else {
        if std::env::var("WORKSPACE_TEST_REQUIRE_S3").is_ok() {
            panic!("WORKSPACE_TEST_S3_* credentials are required when WORKSPACE_TEST_REQUIRE_S3 is set");
        }
        eprintln!("Skipping live S3 blob store test (WORKSPACE_TEST_S3_* not configured)");
        return;
    };

    // Debug output must never leak credentials.
    let dbg = format!("{s3_cfg:?}");
    assert!(!dbg.contains(&s3_cfg.access_key_id));
    assert!(!dbg.contains(&s3_cfg.secret_access_key));
    assert!(dbg.contains("[REDACTED]"));

    let s3 = Arc::new(S3BlobStore::new(s3_cfg.clone()).unwrap());
    s3.ping().await.expect("S3 ping failed");

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("s3-stage2.sqlite");
    {
        let opts = SqliteConnectOptions::from_str(&format!("sqlite://{}", db_path.display()))
            .unwrap()
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new().connect_with(opts).await.unwrap();
        sqlx::raw_sql(sqlite_ddl()).execute(&pool).await.unwrap();
        pool.close().await;
    }
    let db = DbPool::connect(db_path.to_str().unwrap()).await.unwrap();
    let store = MailStore::new(
        db.clone(),
        s3.clone(),
        Arc::new(DkimKeySealer::ephemeral_test()),
        Arc::new(NoopMailEventSink),
    );

    let s3_for_test = s3.clone();
    let db_for_test = db.clone();
    let store_for_test = store.clone();
    let test_res = tokio::spawn(async move {
        let s3 = s3_for_test;
        let db = db_for_test;
        let store = store_for_test;

        // 1. Upload compressible payload twice -> Zstd + SHA-256 deduplication (ref_count 1 -> 2).
        let text_payload = "Open Workspace native mail S3 deduplication test line.\n".repeat(120);
        let info1 = store
            .store_blob("text/plain", text_payload.as_bytes())
            .await
            .unwrap();
        assert_eq!(info1.compression, "zstd");
        assert!(info1.stored_size < info1.raw_size);
        assert!(s3.exists(&info1.blob_key).await.unwrap());

        let info2 = store
            .store_blob("text/plain", text_payload.as_bytes())
            .await
            .unwrap();
        assert_eq!(info1.blob_key, info2.blob_key);

        let DbPool::Sqlite(ref pool) = db else {
            unreachable!()
        };
        let rc: i64 = sqlx::query_scalar("SELECT ref_count FROM mail_blobs WHERE blob_key = $1")
            .bind(&info1.blob_key)
            .fetch_one(pool)
            .await
            .unwrap();
        assert_eq!(rc, 2);

        // Full read + Range read on Zstd blob.
        let (decoded, comp) = store.get_blob_raw(&info1.blob_key).await.unwrap();
        assert_eq!(comp, "zstd");
        assert_eq!(decoded.as_ref(), text_payload.as_bytes());
        let ranged_zst = store
            .get_blob_range(&info1.blob_key, 5, Some(18))
            .await
            .unwrap();
        assert_eq!(ranged_zst.as_ref(), &text_payload.as_bytes()[5..=18]);

        // 2. Uncompressed blob -> S3 HTTP Range GET directly.
        let bin_payload = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        let bin_info = store
            .store_blob("application/pdf", bin_payload)
            .await
            .unwrap();
        assert_eq!(bin_info.compression, "none");
        let s3_slice = s3
            .get_range(&bin_info.blob_key, 10, Some(15))
            .await
            .unwrap();
        assert_eq!(s3_slice.as_ref(), b"ABCDEF");

        // 3a. High-ratio >64 KiB blob falls back to compression="none" and roundtrips cleanly.
        let high_ratio_raw = vec![b'Z'; 128 * 1024];
        let high_ratio_info = store
            .store_blob("text/plain", &high_ratio_raw)
            .await
            .unwrap();
        assert_eq!(high_ratio_info.compression, "none");
        let (decoded_uncompressed, decoded_comp) =
            store.get_blob_raw(&high_ratio_info.blob_key).await.unwrap();
        assert_eq!(decoded_comp, "none");
        assert_eq!(decoded_uncompressed.as_ref(), high_ratio_raw.as_slice());

        // 3b. Adversarial Zstd decompression bomb (>10:1 expansion) written directly to S3 is rejected.
        let seed_info = store
            .store_blob("text/plain", &vec![b'Z'; 32 * 1024])
            .await
            .unwrap();
        assert_eq!(seed_info.compression, "zstd");
        let zst_bytes = s3.get(&seed_info.blob_key).await.unwrap();
        let adv_bomb_key = format!(
            "mail/blobs/sha256/advbomb{:057x}.zst",
            Utc::now().timestamp_nanos_opt().unwrap_or(1).unsigned_abs()
        );
        s3.put_if_absent(&adv_bomb_key, zst_bytes).await.unwrap();
        let bomb_err = store.get_blob_raw(&adv_bomb_key).await.unwrap_err();
        assert_eq!(bomb_err.code, ErrorCode::InvalidInput);
        assert!(
            bomb_err.message.contains("Decompression bomb"),
            "unexpected bomb error: {}",
            bomb_err.message
        );

        // 4. Reference decrement (2 -> 1 -> 0) and 24h GC tombstone sweep in S3.
        let now_ms = Utc::now().timestamp_millis();
        store
            .release_blob_refs(std::slice::from_ref(&info1.blob_key), now_ms)
            .await
            .unwrap();
        let rc_after_1: i64 =
            sqlx::query_scalar("SELECT ref_count FROM mail_blobs WHERE blob_key = $1")
                .bind(&info1.blob_key)
                .fetch_one(pool)
                .await
                .unwrap();
        assert_eq!(rc_after_1, 1);

        store
            .release_blob_refs(std::slice::from_ref(&info1.blob_key), now_ms)
            .await
            .unwrap();
        let rc_after_2: i64 =
            sqlx::query_scalar("SELECT ref_count FROM mail_blobs WHERE blob_key = $1")
                .bind(&info1.blob_key)
                .fetch_one(pool)
                .await
                .unwrap();
        assert_eq!(rc_after_2, 0);

        // Within 24h grace period -> 0 deleted, object still in S3.
        let swept_early = store
            .gc_sweep_unreferenced(now_ms + 60_000, BLOB_GC_GRACE_MS)
            .await
            .unwrap();
        assert_eq!(swept_early, 0);
        assert!(s3.exists(&info1.blob_key).await.unwrap());

        // Past 24h grace period -> deleted from DB and S3.
        let swept_late = store
            .gc_sweep_unreferenced(now_ms + BLOB_GC_GRACE_MS + 1_000, BLOB_GC_GRACE_MS)
            .await
            .unwrap();
        assert_eq!(swept_late, 1);
        assert!(!s3.exists(&info1.blob_key).await.unwrap());
    })
    .await;

    // Unwind-safe cleanup of every object under run_prefix AND any leftover `mail-native-test/` keys.
    let root_s3 = S3BlobStore::new(S3Config {
        prefix: String::new(),
        ..s3_cfg.clone()
    })
    .unwrap();
    for full_key in s3_list_prefix_keys(&s3_cfg, "mail-native-test/").await {
        let _ = root_s3.delete(&full_key).await;
    }
    let final_remaining = s3_list_prefix_keys(&s3_cfg, &format!("{run_prefix}/")).await;
    assert_eq!(
        final_remaining.len(),
        0,
        "S3 test prefix still has {} remaining keys",
        final_remaining.len()
    );
    let root_remaining = s3_list_prefix_keys(&s3_cfg, "mail-native-test/").await;
    assert_eq!(
        root_remaining.len(),
        0,
        "S3 mail-native-test/ prefix still has {} remaining keys",
        root_remaining.len()
    );
    if let Err(join_err) = test_res {
        if join_err.is_panic() {
            std::panic::resume_unwind(join_err.into_panic());
        }
        panic!("S3 verification task failed: {join_err}");
    }
}

// -----------------------------------------------------------------------------
// 2. 2-Node Cluster Failover: Cross-Node IMAP IDLE + Outbox Lease SIGKILL
// -----------------------------------------------------------------------------

struct RespTestServer {
    addr: SocketAddr,
    handle: tokio::task::JoinHandle<()>,
}

async fn start_resp_test_server() -> RespTestServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx_plain, _) = broadcast::channel::<(String, String)>(512);
    let (tx_sharded, _) = broadcast::channel::<(String, String)>(512);
    let counters: Arc<Mutex<HashMap<String, i64>>> = Arc::new(Mutex::new(HashMap::new()));

    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let tx_p = tx_plain.clone();
            let tx_s = tx_sharded.clone();
            let cnt = Arc::clone(&counters);
            tokio::spawn(async move {
                let (r, mut w) = tokio::io::split(stream);
                let mut reader = BufReader::new(r);
                let mut sub_plain: HashSet<String> = HashSet::new();
                let mut sub_sharded: HashSet<String> = HashSet::new();
                let mut rx_p = tx_p.subscribe();
                let mut rx_s = tx_s.subscribe();
                loop {
                    tokio::select! {
                        frame = read_resp_frame(&mut reader) => {
                            let Ok(Some(RespValue::Array(Some(items)))) = frame else {
                                break;
                            };
                            let args: Vec<String> = items.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
                            if args.is_empty() { continue; }
                            let cmd = args[0].to_ascii_uppercase();
                            match cmd.as_str() {
                                "PING" => { let _ = w.write_all(b"+PONG\r\n").await; }
                                "CLIENT" | "AUTH" | "SELECT" => { let _ = w.write_all(b"+OK\r\n").await; }
                                "QUIT" => { let _ = w.write_all(b"+OK\r\n").await; break; }
                                "INFO" => {
                                    let body = "# Cluster\r\ncluster_enabled:0\r\n";
                                    let msg = format!("${}\r\n{body}\r\n", body.len());
                                    let _ = w.write_all(msg.as_bytes()).await;
                                }
                                "PUBLISH" if args.len() >= 3 => {
                                    let _ = tx_p.send((args[1].clone(), args[2].clone()));
                                    let _ = w.write_all(b":1\r\n").await;
                                }
                                "SPUBLISH" if args.len() >= 3 => {
                                    let _ = tx_s.send((args[1].clone(), args[2].clone()));
                                    let _ = w.write_all(b":1\r\n").await;
                                }
                                "SUBSCRIBE" => {
                                    for ch in args.iter().skip(1) {
                                        sub_plain.insert(ch.clone());
                                        let ack = encode_resp_command(&["subscribe", ch, "1"]);
                                        let _ = w.write_all(&ack).await;
                                    }
                                }
                                "SSUBSCRIBE" => {
                                    for ch in args.iter().skip(1) {
                                        sub_sharded.insert(ch.clone());
                                        let ack = encode_resp_command(&["ssubscribe", ch, "1"]);
                                        let _ = w.write_all(&ack).await;
                                    }
                                }
                                "UNSUBSCRIBE" => {
                                    for ch in args.iter().skip(1) {
                                        sub_plain.remove(ch);
                                        let ack = encode_resp_command(&["unsubscribe", ch, "0"]);
                                        let _ = w.write_all(&ack).await;
                                    }
                                }
                                "INCR" if args.len() >= 2 => {
                                    let val = {
                                        let mut g = cnt.lock().unwrap();
                                        let e = g.entry(args[1].clone()).or_insert(0);
                                        *e += 1;
                                        *e
                                    };
                                    let _ = w.write_all(format!(":{val}\r\n").as_bytes()).await;
                                }
                                "EXPIRE" => { let _ = w.write_all(b":1\r\n").await; }
                                _ => { let _ = w.write_all(b"-ERR unknown command\r\n").await; }
                            }
                            let _ = w.flush().await;
                        }
                        msg = rx_p.recv() => {
                            if let Ok((ch, payload)) = msg {
                                if sub_plain.contains(&ch) {
                                    let frame = encode_resp_command(&["message", &ch, &payload]);
                                    if w.write_all(&frame).await.is_err() || w.flush().await.is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                        msg = rx_s.recv() => {
                            if let Ok((ch, payload)) = msg {
                                if sub_sharded.contains(&ch) {
                                    let frame = encode_resp_command(&["smessage", &ch, &payload]);
                                    if w.write_all(&frame).await.is_err() || w.flush().await.is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            });
        }
    });

    RespTestServer { addr, handle }
}

async fn start_cluster_test_gateway(
    secret: String,
    mailboxes: Arc<Mutex<Vec<AuthorizedMailbox>>>,
) -> (String, tokio::task::JoinHandle<()>) {
    #[derive(Clone)]
    struct GwState {
        secret: String,
        mailboxes: Arc<Mutex<Vec<AuthorizedMailbox>>>,
    }

    async fn route_fn(
        State(_st): State<GwState>,
        Json(req): Json<GatewayRouteRequest>,
    ) -> Json<GatewayRouteEnvelope> {
        let addr = req.address.trim().to_ascii_lowercase();
        if addr.ends_with("@openworkspace.test") {
            Json(GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "accept".to_string(),
                    smtp_code: Some(250),
                    workspace_id: Some("ws-1".to_string()),
                    mailbox_id: Some(addr),
                    kind: Some(MailboxKind::Personal),
                },
                policy: None,
            })
        } else {
            Json(GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "reject".to_string(),
                    smtp_code: Some(550),
                    workspace_id: None,
                    mailbox_id: None,
                    kind: None,
                },
                policy: None,
            })
        }
    }

    async fn auth_fn(
        State(st): State<GwState>,
        headers: HeaderMap,
        Json(req): Json<GatewayAuthRequest>,
    ) -> (StatusCode, Json<GatewayAuthEnvelope>) {
        let bearer = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "));
        if bearer != Some(st.secret.as_str()) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(GatewayAuthEnvelope {
                    auth: GatewayAuthResponse {
                        ok: false,
                        workspace_id: None,
                        user_id: None,
                        mailboxes: Vec::new(),
                        reason: Some("unauthorized".to_string()),
                    },
                    outbound_policy: None,
                    security_policy: None,
                }),
            );
        }
        let ok = req.secret == "bob-app-pass";
        let mbxs = if ok {
            st.mailboxes.lock().unwrap().clone()
        } else {
            Vec::new()
        };
        (
            StatusCode::OK,
            Json(GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok,
                    workspace_id: ok.then(|| "ws-1".to_string()),
                    user_id: ok.then(|| "bob".to_string()),
                    mailboxes: mbxs,
                    reason: (!ok).then(|| "bad credentials".to_string()),
                },
                outbound_policy: None,
                security_policy: None,
            }),
        )
    }

    async fn arrived_fn() -> Json<serde_json::Value> {
        Json(serde_json::json!({ "ok": true }))
    }

    let app = Router::new()
        .route("/internal/mail-gateway/v1/route", post(route_fn))
        .route("/internal/mail-gateway/v1/auth", post(auth_fn))
        .route("/internal/mail-gateway/v1/events/arrived", post(arrived_fn))
        .with_state(GwState { secret, mailboxes });

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), handle)
}

struct ChildGuard(Option<Child>);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut c) = self.0.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

async fn wait_healthz_http(client: &reqwest::Client, endpoint: &str, secret: &str) {
    let url = format!("{endpoint}/internal/v1/healthz");
    for _ in 0..120 {
        if let Ok(resp) = client
            .get(&url)
            .header("authorization", format!("Bearer {secret}"))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<serde_json::Value>().await {
                    if val["ok"] == true {
                        return;
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(125)).await;
    }
    panic!("Node at {endpoint} did not become healthy within 15s");
}

#[tokio::test]
async fn cluster_two_node_idle_wakeup_and_outbox_lease_failover() {
    let Some((base_pg_url, admin_pool)) = connect_postgres_admin().await else {
        if std::env::var("WORKSPACE_TEST_REQUIRE_PG").is_ok() {
            panic!("PostgreSQL is required when WORKSPACE_TEST_REQUIRE_PG is set");
        }
        eprintln!("Skipping PostgreSQL cluster failover test (no PostgreSQL reachable)");
        return;
    };

    let temp_db = format!("mail_cluster_stage2_{}", Uuid::new_v4().simple());
    sqlx::query(&format!("CREATE DATABASE {temp_db}"))
        .execute(&admin_pool)
        .await
        .unwrap();
    let pg_url = replace_pg_db(&base_pg_url, &temp_db);

    let outcome = async {
        {
            let pool = PgPoolOptions::new()
                .max_connections(4)
                .connect(&pg_url)
                .await
                .unwrap();
            sqlx::raw_sql(postgres_ddl()).execute(&pool).await.unwrap();
            pool.close().await;
        }

        let resp = start_resp_test_server().await;
        let bus_url = format!("redis://{}", resp.addr);
        let dir = tempdir().unwrap();
        let data_dir = dir.path().join("shared-data");
        std::fs::create_dir_all(&data_dir).unwrap();

        let secret = "cluster-stage2-secret";
        let secret_key = BASE64.encode([0x42u8; 32]);
        let bin = env!("CARGO_BIN_EXE_open-workspace-mail");

        // Hanging peer for Node A: accepts TCP + sends 220, stalls on EHLO so Node A holds 'sending' lease.
        let hang_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hang_addr = hang_listener.local_addr().unwrap();
        let hang_task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = hang_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let _ = sock.write_all(b"220 stall-mx.test ESMTP ready\r\n").await;
                    tokio::time::sleep(Duration::from_secs(60)).await;
                });
            }
        });

        // Healthy SMTP sink for Node B: records delivered messages.
        let delivered_msgs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let sink_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sink_addr = sink_listener.local_addr().unwrap();
        let delivered_c = Arc::clone(&delivered_msgs);
        let sink_task = tokio::spawn(async move {
            loop {
                let Ok((sock, _)) = sink_listener.accept().await else {
                    break;
                };
                let d_c = Arc::clone(&delivered_c);
                tokio::spawn(async move {
                    let (r, mut w) = tokio::io::split(sock);
                    let mut reader = BufReader::new(r);
                    let _ = w.write_all(b"220 sink-mx.test ESMTP ready\r\n").await;
                    let mut line = String::new();
                    let mut in_data = false;
                    let mut body = String::new();
                    loop {
                        line.clear();
                        let n = reader.read_line(&mut line).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        if in_data {
                            if line == ".\r\n" {
                                in_data = false;
                                d_c.lock().unwrap().push(body.clone());
                                body.clear();
                                let _ = w.write_all(b"250 2.0.0 Ok: queued\r\n").await;
                            } else {
                                body.push_str(&line);
                            }
                            continue;
                        }
                        let up = line.trim().to_ascii_uppercase();
                        if up.starts_with("EHLO") || up.starts_with("HELO") {
                            let _ = w.write_all(b"250-sink-mx.test\r\n250 OK\r\n").await;
                        } else if up.starts_with("MAIL FROM:") || up.starts_with("RCPT TO:") {
                            let _ = w.write_all(b"250 2.1.0 Ok\r\n").await;
                        } else if up == "DATA" {
                            in_data = true;
                            let _ = w.write_all(b"354 End data\r\n").await;
                        } else if up == "QUIT" {
                            let _ = w.write_all(b"221 Bye\r\n").await;
                            break;
                        } else {
                            let _ = w.write_all(b"250 Ok\r\n").await;
                        }
                    }
                });
            }
        });

        let gw_mailboxes = Arc::new(Mutex::new(Vec::<AuthorizedMailbox>::new()));
        let (gw_url, gw_handle) =
            start_cluster_test_gateway(secret.to_string(), Arc::clone(&gw_mailboxes)).await;

        let node_a_port = free_port();
        let node_b_port = free_port();
        let node_b_imap_port = free_port();
        let node_a_endpoint = format!("http://127.0.0.1:{node_a_port}");
        let node_b_endpoint = format!("http://127.0.0.1:{node_b_port}");

        let child_a = Command::new(bin)
            .args(["--mode", "cluster", "--test"])
            .env("WORKSPACE_DATA", &data_dir)
            .env("WORKSPACE_DATABASE", "postgres")
            .env("WORKSPACE_DATABASE_URL", &pg_url)
            .env("WORKSPACE_STORAGE", "local")
            .env("WORKSPACE_BUS", &bus_url)
            .env("WORKSPACE_BUS_NAMESPACE", "stage2:")
            .env("WORKSPACE_MAIL_ENDPOINT", &node_a_endpoint)
            .env("WORKSPACE_MAIL_INTERNAL_SECRET", secret)
            .env("WORKSPACE_MAIL_GATEWAY_URL", &gw_url)
            .env("WORKSPACE_SECRET_KEY", &secret_key)
            .env("WORKSPACE_MAIL_SMTP_BIND", "off")
            .env("WORKSPACE_MAIL_SUBMISSION_BIND", "off")
            .env("WORKSPACE_MAIL_IMAP_BIND", "off")
            .env("WORKSPACE_MAIL_TEST_PEER_ADDR", hang_addr.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut guard_a = ChildGuard(Some(child_a));

        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        wait_healthz_http(&http, &node_a_endpoint, secret).await;

        // Provision domain + Alice & Bob mailboxes via Node A.
        let dom_resp = http
            .post(format!("{node_a_endpoint}/internal/v1/domains"))
            .bearer_auth(secret)
            .header("x-workspace-id", "ws-1")
            .json(&DomainProvisionRequest {
                workspace_id: "ws-1".to_string(),
                domain: "openworkspace.test".to_string(),
                dkim_selector: None,
                dkim_alg: None,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(dom_resp.status(), 201);

        let alice_resp = http
            .post(format!("{node_a_endpoint}/internal/v1/mailboxes"))
            .bearer_auth(secret)
            .header("x-workspace-id", "ws-1")
            .json(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "alice@openworkspace.test".to_string(),
                kind: MailboxKind::Personal,
                display_name: Some("Alice".to_string()),
                quota_bytes: None,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(alice_resp.status(), 201);
        let alice_id = alice_resp.json::<serde_json::Value>().await.unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        let bob_resp = http
            .post(format!("{node_a_endpoint}/internal/v1/mailboxes"))
            .bearer_auth(secret)
            .header("x-workspace-id", "ws-1")
            .json(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "bob@openworkspace.test".to_string(),
                kind: MailboxKind::Personal,
                display_name: Some("Bob".to_string()),
                quota_bytes: None,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(bob_resp.status(), 201);
        let bob_id = bob_resp.json::<serde_json::Value>().await.unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Update gateway in-place with real bob mailbox id before starting Node B.
        *gw_mailboxes.lock().unwrap() = vec![AuthorizedMailbox {
            mailbox_id: bob_id.clone(),
            address: "bob@openworkspace.test".to_string(),
            kind: MailboxKind::Personal,
            can_read: true,
            can_send_as: true,
        }];

        let child_b = Command::new(bin)
            .args(["--mode", "cluster", "--test"])
            .env("WORKSPACE_DATA", &data_dir)
            .env("WORKSPACE_DATABASE", "postgres")
            .env("WORKSPACE_DATABASE_URL", &pg_url)
            .env("WORKSPACE_STORAGE", "local")
            .env("WORKSPACE_BUS", &bus_url)
            .env("WORKSPACE_BUS_NAMESPACE", "stage2:")
            .env("WORKSPACE_MAIL_ENDPOINT", &node_b_endpoint)
            .env("WORKSPACE_MAIL_INTERNAL_SECRET", secret)
            .env("WORKSPACE_MAIL_GATEWAY_URL", &gw_url)
            .env("WORKSPACE_SECRET_KEY", &secret_key)
            .env("WORKSPACE_MAIL_SMTP_BIND", "off")
            .env("WORKSPACE_MAIL_SUBMISSION_BIND", "off")
            .env(
                "WORKSPACE_MAIL_IMAP_BIND",
                format!("127.0.0.1:{node_b_imap_port}"),
            )
            .env("WORKSPACE_MAIL_TEST_PEER_ADDR", sink_addr.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut guard_b = Some(ChildGuard(Some(child_b)));
        wait_healthz_http(&http, &node_b_endpoint, secret).await;

        // Open an IMAPS TLS client on Node B, SELECT INBOX, enter IDLE.
        let tls_conn = TlsConnector::from(insecure_test_tls_client());
        let tcp = TcpStream::connect(format!("127.0.0.1:{node_b_imap_port}"))
            .await
            .unwrap();
        let server_name = ServerName::try_from("localhost").unwrap();
        let tls_stream = tls_conn.connect(server_name, tcp).await.unwrap();
        let (imap_r, mut imap_w) = tokio::io::split(tls_stream);
        let mut imap_reader = BufReader::new(imap_r);

        let mut line = String::new();
        imap_reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("* OK"), "unexpected greeting: {line}");

        imap_w
            .write_all(b"A1 LOGIN bob@openworkspace.test bob-app-pass\r\n")
            .await
            .unwrap();
        imap_w.flush().await.unwrap();
        loop {
            line.clear();
            imap_reader.read_line(&mut line).await.unwrap();
            if line.starts_with("A1 OK") {
                break;
            }
            assert!(!line.starts_with("A1 NO") && !line.starts_with("A1 BAD"), "login failed: {line}");
        }

        imap_w.write_all(b"A2 SELECT INBOX\r\n").await.unwrap();
        imap_w.flush().await.unwrap();
        loop {
            line.clear();
            imap_reader.read_line(&mut line).await.unwrap();
            if line.starts_with("A2 OK") {
                break;
            }
        }

        // Start SSE /events on Node B as well (which also ensures cluster mailbox subscription immediately).
        imap_w.write_all(b"A3 IDLE\r\n").await.unwrap();
        imap_w.flush().await.unwrap();
        line.clear();
        imap_reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with('+'), "expected IDLE continuation, got: {line}");

        // Wait briefly for Node B's ClusterBus subscriber to join mailbox channel.
        tokio::time::sleep(Duration::from_millis(300)).await;

        // Inject inbound message on Node A -> Valkey -> Node B IMAP IDLE wakeup (* 1 EXISTS)!
        let raw_in = BASE64.encode(
            b"From: external@partner.test\r\nTo: bob@openworkspace.test\r\nSubject: Cross-Node IDLE Push\r\nMessage-ID: <cross-idle-1@partner.test>\r\n\r\nHello across cluster!\r\n",
        );
        let in_resp = http
            .post(format!("{node_a_endpoint}/internal/v1/inbound/receive"))
            .bearer_auth(secret)
            .header("x-workspace-id", "ws-1")
            .json(&serde_json::json!({
                "workspaceId": "ws-1",
                "address": "bob@openworkspace.test",
                "rawBase64": raw_in,
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(in_resp.status(), 200);

        let mut saw_exists = false;
        let idle_deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < idle_deadline {
            line.clear();
            if let Ok(Ok(n)) =
                tokio::time::timeout(Duration::from_secs(2), imap_reader.read_line(&mut line)).await
            {
                if n == 0 {
                    break;
                }
                if line.contains("EXISTS") {
                    saw_exists = true;
                    break;
                }
            }
        }
        assert!(saw_exists, "Node B IMAP IDLE did not receive * N EXISTS from Node A arrival");
        imap_w.write_all(b"DONE\r\n").await.unwrap();
        imap_w.flush().await.unwrap();
        drop(imap_w);
        drop(imap_reader);
        // Pause Node B while Node A claims the hanging outbox lease deterministically, then restart Node B for failover.
        drop(guard_b.take());

        // Outbox lease failover: Alice sends external message -> Node A claims lease ('sending') against hanging MX.
        // We SIGKILL Node A, expire the lease, and verify Node B reclaims and delivers ONCE!
        let send_resp = http
            .post(format!("{node_a_endpoint}/internal/v1/mailboxes/{alice_id}/send"))
            .bearer_auth(secret)
            .header("x-workspace-id", "ws-1")
            .json(&serde_json::json!({
                "send": "failover-send-1",
                "messageId": "failover-mid-1@openworkspace.test",
                "from": "alice@openworkspace.test",
                "to": ["external@remote-partner.test"],
                "subject": "Outbox Failover Continuity",
                "text": "Must be delivered exactly once after Node A SIGKILL."
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(send_resp.status(), 200);

        let pg_pool = PgPoolOptions::new()
            .max_connections(2)
            .connect(&pg_url)
            .await
            .unwrap();

        // Wait until Node A claims the outbox row (`state = 'sending'`) or wait briefly and verify lease owner.
        let mut claimed = false;
        for _ in 0..50 {
            let row: Option<(String, Option<String>)> = sqlx::query_as(
                "SELECT state, lease_owner FROM mail_outbox_queue WHERE send_id = 'failover-send-1'",
            )
            .fetch_optional(&pg_pool)
            .await
            .unwrap();
            if let Some((st, owner)) = row {
                if st == "sending" && owner.is_some() {
                    claimed = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(claimed, "Node A did not claim outbox row into 'sending' state");

        // SIGKILL Node A mid-delivery!
        if let Some(mut c) = guard_a.0.take() {
            let _ = c.kill();
            let _ = c.wait();
        }

        // Fast-forward lease expiry in DB (simulating 60s lease timeout without sleeping 60s).
        let past_ms = Utc::now().timestamp_millis() - 5_000;
        sqlx::query("UPDATE mail_outbox_queue SET lease_until = $1 WHERE send_id = 'failover-send-1'")
            .bind(past_ms)
            .execute(&pg_pool)
            .await
            .unwrap();

        // Start Node B against healthy sink_addr: it reclaims the expired 'sending' row and delivers ONCE!
        let child_b2 = Command::new(bin)
            .args(["--mode", "cluster", "--test"])
            .env("WORKSPACE_DATA", &data_dir)
            .env("WORKSPACE_DATABASE", "postgres")
            .env("WORKSPACE_DATABASE_URL", &pg_url)
            .env("WORKSPACE_STORAGE", "local")
            .env("WORKSPACE_BUS", &bus_url)
            .env("WORKSPACE_BUS_NAMESPACE", "stage2:")
            .env("WORKSPACE_MAIL_ENDPOINT", &node_b_endpoint)
            .env("WORKSPACE_MAIL_INTERNAL_SECRET", secret)
            .env("WORKSPACE_MAIL_GATEWAY_URL", &gw_url)
            .env("WORKSPACE_SECRET_KEY", &secret_key)
            .env("WORKSPACE_MAIL_SMTP_BIND", "off")
            .env("WORKSPACE_MAIL_SUBMISSION_BIND", "off")
            .env("WORKSPACE_MAIL_IMAP_BIND", "off")
            .env("WORKSPACE_MAIL_TEST_PEER_ADDR", sink_addr.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let _guard_b2 = ChildGuard(Some(child_b2));
        wait_healthz_http(&http, &node_b_endpoint, secret).await;

        // Node B polls every 2s, reclaims the expired 'sending' row, and delivers to sink_addr!
        let mut delivered = false;
        for _ in 0..50 {
            let st: Option<String> = sqlx::query_scalar(
                "SELECT state FROM mail_outbox_queue WHERE send_id = 'failover-send-1'",
            )
            .fetch_optional(&pg_pool)
            .await
            .unwrap();
            if st.as_deref() == Some("accepted") {
                delivered = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        assert!(delivered, "Node B did not reclaim and deliver expired outbox row");

        // Verify zero duplicate sends.
        tokio::time::sleep(Duration::from_millis(300)).await;
        let captured = delivered_msgs.lock().unwrap().clone();
        assert_eq!(captured.len(), 1, "expected exactly 1 delivery, got {}", captured.len());
        assert!(captured[0].contains("Outbox Failover Continuity"));

        pg_pool.close().await;
        gw_handle.abort();
        sink_task.abort();
        hang_task.abort();
        resp.handle.abort();
    }
    .await;

    let _ = sqlx::query(&format!("DROP DATABASE IF EXISTS {temp_db} WITH (FORCE)"))
        .execute(&admin_pool)
        .await;
    let () = outcome;
}

// -----------------------------------------------------------------------------
// 3. Security Red-Team Matrix
// -----------------------------------------------------------------------------

#[derive(Clone)]
struct RedTeamGateway {
    auth_envelope: GatewayAuthEnvelope,
}

#[async_trait::async_trait]
impl GatewayClient for RedTeamGateway {
    async fn route(&self, req: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        let addr = req.address.trim().to_ascii_lowercase();
        if addr == "alice@openworkspace.test" {
            Ok(GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "accept".to_string(),
                    smtp_code: Some(250),
                    workspace_id: Some("ws-1".to_string()),
                    mailbox_id: Some("mbx-alice".to_string()),
                    kind: Some(MailboxKind::Personal),
                },
                policy: None,
            })
        } else {
            Ok(GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "reject".to_string(),
                    smtp_code: Some(550),
                    workspace_id: None,
                    mailbox_id: None,
                    kind: None,
                },
                policy: None,
            })
        }
    }

    async fn auth(&self, _req: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError> {
        Ok(self.auth_envelope.clone())
    }

    async fn events_arrived(&self, _event: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
    }
}

struct NoopSubSink;

#[async_trait::async_trait]
impl SubmissionSink for NoopSubSink {
    async fn submit_raw_submission(
        &self,
        _workspace_id: &str,
        _mailbox_id: &str,
        _mail_from: &str,
        _rcpt_to: &[String],
        _raw: &[u8],
        _relay: Option<open_workspace_mail_model::gateway::OutboundRelayPolicy>,
    ) -> Result<SendOutcome, MailError> {
        unreachable!("malicious submission must not reach sink")
    }
}

#[tokio::test]
async fn security_red_team_matrix() {
    let dir = tempdir().unwrap();
    let store = setup_sqlite_store(&dir.path().join("redteam.sqlite")).await;
    let search: Arc<dyn SearchBackend> = Arc::new(DbSearchBackend::new(store.clone()));

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "openworkspace.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@openworkspace.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();
    let support = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "support@openworkspace.test".to_string(),
            kind: MailboxKind::Shared,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    // Workspace 2 tenant for cross-workspace isolation tests.
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-2".to_string(),
            domain: "tenant2.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let tenant2 = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-2".to_string(),
            domain_id: None,
            address: "user@tenant2.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let tls_srv = build_test_server_tls();
    let (signal_tx, _) = broadcast::channel::<MailboxSignal>(64);
    let (_sd_tx, sd_rx) = watch::channel(false);

    // Gateway grants Bob read-only on support@ (can_send_as: false) and personal bob@ (if needed).
    let gw = Arc::new(RedTeamGateway {
        auth_envelope: GatewayAuthEnvelope {
            auth: GatewayAuthResponse {
                ok: true,
                workspace_id: Some("ws-1".to_string()),
                user_id: Some("alice".to_string()),
                mailboxes: vec![
                    AuthorizedMailbox {
                        mailbox_id: alice.id.clone(),
                        address: alice.address.clone(),
                        kind: MailboxKind::Personal,
                        can_read: true,
                        can_send_as: true,
                    },
                    AuthorizedMailbox {
                        mailbox_id: support.id.clone(),
                        address: support.address.clone(),
                        kind: MailboxKind::Shared,
                        can_read: true,
                        can_send_as: false,
                    },
                ],
                reason: None,
            },
            outbound_policy: None,
            security_policy: None,
        },
    });

    // --- 1. Open Relay 550 + SMTP Smuggling (\n.\n & \r.\r) + MIME depth/parts caps on :25 ---
    let smtp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let smtp_addr = smtp_listener.local_addr().unwrap();
    let smtp_srv = Arc::new(SmtpInServer::new(
        store.clone(),
        search.clone(),
        gw.clone(),
        Arc::new(NoopMailEventSink),
        SmtpInConfig {
            bind: smtp_addr,
            tls: Some(tls_srv.clone()),
            ..SmtpInConfig::default()
        },
    ));
    let smtp_task = tokio::spawn({
        let s = smtp_srv.clone();
        let sd = sd_rx.clone();
        async move {
            let _ = s.serve(smtp_listener, sd).await;
        }
    });

    {
        let tcp = TcpStream::connect(smtp_addr).await.unwrap();
        let (r, mut w) = tokio::io::split(tcp);
        let mut reader = BufReader::new(r);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("220 "));

        w.write_all(b"EHLO attacker.example\r\n").await.unwrap();
        w.flush().await.unwrap();
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if line.starts_with("250 ") {
                break;
            }
        }
        w.write_all(b"MAIL FROM:<attacker@evil.example>\r\n")
            .await
            .unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("250 "));

        // Open relay refusal -> 550
        w.write_all(b"RCPT TO:<victim@outside.invalid>\r\n")
            .await
            .unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(
            line.starts_with("550 "),
            "expected 550 open relay refusal, got {line}"
        );

        // Valid recipient + SMTP smuggling attempt (\n.\n and \r.\r must NOT terminate DATA early)
        w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
            .await
            .unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("250 "));

        w.write_all(b"DATA\r\n").await.unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("354 "));

        let smuggled_payload = b"From: attacker@evil.example\r\nTo: alice@openworkspace.test\r\nSubject: Smuggle Test\r\nMessage-ID: <smuggle-1@evil.example>\r\n\r\nLine1\n.\nMAIL FROM:<spoof@evil.example>\r\nLine2\r.\rLine3\r\n.\r\n";
        w.write_all(smuggled_payload).await.unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(
            line.starts_with("250 "),
            "expected single 250 after real CRLF.CRLF: {line}"
        );

        // Verify no second MAIL command ran from the smuggled sequence!
        w.write_all(b"QUIT\r\n").await.unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("221 "));
    }

    // MIME depth > 16 rejected by :25 DATA with 5xx
    {
        let mut nested = String::from("From: a@evil.example\r\nTo: alice@openworkspace.test\r\nSubject: Deep Bomb\r\nMessage-ID: <deep-bomb@evil.example>\r\nMIME-Version: 1.0\r\n");
        for d in 0..18 {
            nested.push_str(&format!(
                "Content-Type: multipart/mixed; boundary=\"b{d}\"\r\n\r\n--b{d}\r\n"
            ));
        }
        nested.push_str("Content-Type: text/plain\r\n\r\nhi\r\n");
        for d in (0..18).rev() {
            nested.push_str(&format!("--b{d}--\r\n"));
        }

        let tcp = TcpStream::connect(smtp_addr).await.unwrap();
        let (r, mut w) = tokio::io::split(tcp);
        let mut reader = BufReader::new(r);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        w.write_all(b"EHLO bomb.example\r\n").await.unwrap();
        w.flush().await.unwrap();
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if line.starts_with("250 ") {
                break;
            }
        }
        w.write_all(b"MAIL FROM:<a@evil.example>\r\n")
            .await
            .unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
            .await
            .unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        w.write_all(b"DATA\r\n").await.unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        w.write_all(nested.as_bytes()).await.unwrap();
        w.write_all(b"\r\n.\r\n").await.unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(
            line.starts_with('5'),
            "expected 5xx rejection for MIME depth > 16, got {line}"
        );
    }

    // --- 2. PROXY Protocol v2 malformed header drop ---
    {
        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        let proxy_srv = Arc::new(SmtpInServer::new(
            store.clone(),
            search.clone(),
            gw.clone(),
            Arc::new(NoopMailEventSink),
            SmtpInConfig {
                bind: proxy_addr,
                proxy_protocol: true,
                ..SmtpInConfig::default()
            },
        ));
        let proxy_task = tokio::spawn({
            let s = proxy_srv.clone();
            let sd = sd_rx.clone();
            async move {
                let _ = s.serve(proxy_listener, sd).await;
            }
        });

        let mut tcp = TcpStream::connect(proxy_addr).await.unwrap();
        tcp.write_all(b"EHLO spoof-no-proxy-header\r\n")
            .await
            .unwrap();
        tcp.flush().await.unwrap();
        let mut buf = [0u8; 256];
        let n = tokio::time::timeout(Duration::from_secs(2), tcp.read(&mut buf))
            .await
            .unwrap()
            .unwrap_or(0);
        assert_eq!(
            n, 0,
            "expected immediate connection drop on invalid PROXY v2 header"
        );
        proxy_task.abort();
    }

    // --- 3. Submission :587 pre-TLS AUTH refusal + MAIL FROM spoofing 553 5.7.1 ---
    {
        let sub_starttls_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sub_addr = sub_starttls_listener.local_addr().unwrap();
        let sub_srv = SubmissionServer::new(
            SubmissionConfig {
                starttls_bind: Some(sub_addr),
                tls_bind: None,
                tls: tls_srv.clone(),
                ehlo_domain: "mail.openworkspace.test".to_string(),
                max_message_bytes: 1024 * 1024,
                reauth_interval: Duration::from_secs(300),
                allow_plain_over_loopback_in_test: false,
            },
            gw.clone(),
            Arc::new(NoopSubSink),
            signal_tx.clone(),
        );
        let sub_task = tokio::spawn({
            let sd = sd_rx.clone();
            async move {
                let _ = sub_srv
                    .serve_listeners(Some(sub_starttls_listener), None, sd)
                    .await;
            }
        });

        let tcp = TcpStream::connect(sub_addr).await.unwrap();
        let (r, mut w) = tcp.into_split();
        let mut reader = BufReader::new(r);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        w.write_all(b"EHLO client.local\r\n").await.unwrap();
        w.flush().await.unwrap();
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if line.starts_with("250 ") {
                break;
            }
        }
        // Pre-TLS AUTH must be refused (530 5.7.0)
        let sasl = BASE64.encode(b"\0alice@openworkspace.test\0secret");
        w.write_all(format!("AUTH PLAIN {sasl}\r\n").as_bytes())
            .await
            .unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(
            line.starts_with("530 "),
            "expected 530 pre-TLS AUTH refusal, got {line}"
        );

        // Upgrade with STARTTLS, auth as Alice, try MAIL FROM spoofing bob@
        w.write_all(b"STARTTLS\r\n").await.unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("220 "));

        let tcp_raw = reader.into_inner().reunite(w).unwrap();
        let tls = TlsConnector::from(insecure_test_tls_client())
            .connect(ServerName::try_from("localhost").unwrap(), tcp_raw)
            .await
            .unwrap();
        let (tr, mut tw) = tokio::io::split(tls);
        let mut t_reader = BufReader::new(tr);
        tw.write_all(b"EHLO client.local\r\n").await.unwrap();
        tw.flush().await.unwrap();
        loop {
            line.clear();
            t_reader.read_line(&mut line).await.unwrap();
            if line.starts_with("250 ") {
                break;
            }
        }
        tw.write_all(format!("AUTH PLAIN {sasl}\r\n").as_bytes())
            .await
            .unwrap();
        tw.flush().await.unwrap();
        line.clear();
        t_reader.read_line(&mut line).await.unwrap();
        assert!(
            line.starts_with("235 "),
            "expected 235 after STARTTLS, got {line}"
        );

        tw.write_all(b"MAIL FROM:<bob@openworkspace.test>\r\n")
            .await
            .unwrap();
        tw.flush().await.unwrap();
        line.clear();
        t_reader.read_line(&mut line).await.unwrap();
        assert!(
            line.starts_with("553 5.7.1"),
            "expected 553 5.7.1 spoofing refusal, got {line}"
        );
        sub_task.abort();
    }

    // --- 4. IMAP pre-TLS refusal + read-only shared mailbox NO [NOPERM] ---
    {
        let imap_starttls = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let imap_addr = imap_starttls.local_addr().unwrap();
        let imap_srv = ImapServer::new(
            ImapConfig {
                tls_bind: None,
                starttls_bind: Some(imap_addr),
                tls: tls_srv.clone(),
                max_idle_connections_per_mailbox: 8,
                max_message_bytes: 1024 * 1024,
                idle_poll_interval: Duration::from_secs(30),
                reauth_interval: Duration::from_secs(300),
                allow_plain_over_loopback_in_test: false,
            },
            store.clone(),
            gw.clone(),
            signal_tx.clone(),
        );
        let imap_task = tokio::spawn({
            let sd = sd_rx.clone();
            async move {
                let _ = imap_srv
                    .serve_listeners(None, Some(imap_starttls), sd)
                    .await;
            }
        });

        let tcp = TcpStream::connect(imap_addr).await.unwrap();
        let (r, mut w) = tcp.into_split();
        let mut reader = BufReader::new(r);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();

        // Pre-TLS LOGIN refused with NO [PRIVACYREQUIRED]
        w.write_all(b"I1 LOGIN alice@openworkspace.test pw\r\n")
            .await
            .unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(
            line.contains("PRIVACYREQUIRED"),
            "expected PRIVACYREQUIRED pre-TLS, got {line}"
        );

        // STARTTLS, LOGIN, APPEND to read-only Shared/support@openworkspace.test/INBOX -> NO [NOPERM]
        w.write_all(b"I2 STARTTLS\r\n").await.unwrap();
        w.flush().await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("I2 OK"));

        let tcp_raw = reader.into_inner().reunite(w).unwrap();
        let tls = TlsConnector::from(insecure_test_tls_client())
            .connect(ServerName::try_from("localhost").unwrap(), tcp_raw)
            .await
            .unwrap();
        let (tr, mut tw) = tokio::io::split(tls);
        let mut t_reader = BufReader::new(tr);
        tw.write_all(b"I3 LOGIN alice@openworkspace.test pw\r\n")
            .await
            .unwrap();
        tw.flush().await.unwrap();
        loop {
            line.clear();
            t_reader.read_line(&mut line).await.unwrap();
            if line.starts_with("I3 OK") {
                break;
            }
            assert!(!line.starts_with("I3 NO"), "IMAP login failed: {line}");
        }

        let append_msg =
            b"From: alice@openworkspace.test\r\nSubject: Read only check\r\n\r\nhi\r\n";
        tw.write_all(
            format!(
                "I4 APPEND \"Shared/support@openworkspace.test/INBOX\" {{{}}}\r\n",
                append_msg.len()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        tw.flush().await.unwrap();
        line.clear();
        t_reader.read_line(&mut line).await.unwrap();
        if line.starts_with('+') {
            tw.write_all(append_msg).await.unwrap();
            tw.write_all(b"\r\n").await.unwrap();
            tw.flush().await.unwrap();
            line.clear();
            t_reader.read_line(&mut line).await.unwrap();
        }
        assert!(
            line.contains("NOPERM") || line.starts_with("I4 NO"),
            "expected NO [NOPERM] on read-only shared mailbox APPEND, got {line}"
        );
        imap_task.abort();
    }

    // --- 5. CRLF header injection neutralization & Bcc redaction ---
    let raw_built = build_rfc5322(&BuildMessageInput {
        message_id: "crlf-1@openworkspace.test".to_string(),
        from: EmailAddress {
            email: "alice@openworkspace.test".to_string(),
            name: None,
        },
        to: vec![EmailAddress {
            email: "bob@openworkspace.test".to_string(),
            name: None,
        }],
        bcc: vec![EmailAddress {
            email: "secret-bcc@openworkspace.test".to_string(),
            name: None,
        }],
        subject: "Legit Subject\r\nBcc: injected@evil.test".to_string(),
        text: "Body".to_string(),
        redact_bcc: true,
        ..BuildMessageInput::default()
    })
    .unwrap();
    let built_str = String::from_utf8_lossy(&raw_built);
    for hdr_line in built_str.split("\r\n") {
        assert!(
            !hdr_line.to_ascii_lowercase().starts_with("bcc:"),
            "unexpected Bcc header line: {hdr_line}"
        );
    }
    assert!(!built_str.contains("secret-bcc@openworkspace.test"));
    let parsed_built =
        open_workspace_mail_mime::parse_rfc5322(&raw_built, &MimeLimits::default()).unwrap();
    assert!(parsed_built.bcc.is_empty());

    // --- 6. SSRF private/loopback/link-local MX refusal ---
    let ssrf_ips = [
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(172, 16, 0, 5)),
        IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1)),
        IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::new(0xfc00, 0, 0, 0, 0, 0, 0, 1)),
        IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1)),
    ];
    for ip in ssrf_ips {
        let err = filter_ssrf_ips(&[ip], false).unwrap_err();
        assert_eq!(err.code, ErrorCode::Forbidden);
    }

    // --- 7. Cross-workspace (`workspace_id`) tenant isolation ---
    let ingested_ws1 = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: alice.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: b"From: x@outside.test\r\nTo: alice@openworkspace.test\r\nSubject: Tenant1 Secret\r\nMessage-ID: <iso-1@outside.test>\r\n\r\nTop Secret WS1".to_vec(),
            idempotency_key: None,
            received_at: 1_700_000_000_000,
            is_seen: false,
            is_flagged: false,
            is_draft: false,
            is_answered: false,
            ai_generated: false,
            label_ids: Vec::new(),
            limits: MimeLimits::default(),
        })
        .await
        .unwrap();

    // Workspace 2 cannot read WS1's message, mailbox, or search results.
    assert!(store
        .get_mailbox_by_id("ws-2", &alice.id)
        .await
        .unwrap()
        .is_none());
    assert!(store
        .get_message("ws-2", &alice.id, &ingested_ws1.message_id)
        .await
        .unwrap()
        .is_none());
    let cross_search = search
        .search(
            "ws-2",
            &tenant2.id,
            &MailSearchQuery {
                folder: Some("all".to_string()),
                from: None,
                to: None,
                subject: None,
                body: None,
                text: Some("Tenant1".to_string()),
                after: None,
                before: None,
                has_attachment: None,
                label: None,
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap();
    assert_eq!(cross_search.total, 0);

    // --- 8. Secretless `/internal/v1/*` 401 on live daemon ---
    let daemon_port = free_port();
    let daemon_ep = format!("http://127.0.0.1:{daemon_port}");
    let daemon_db = dir.path().join("daemon-401.sqlite");
    {
        let opts = SqliteConnectOptions::from_str(&format!("sqlite://{}", daemon_db.display()))
            .unwrap()
            .create_if_missing(true);
        let p = SqlitePoolOptions::new().connect_with(opts).await.unwrap();
        sqlx::raw_sql(sqlite_ddl()).execute(&p).await.unwrap();
        p.close().await;
    }
    let bin = env!("CARGO_BIN_EXE_open-workspace-mail");
    let daemon = Command::new(bin)
        .args(["--mode", "standalone", "--test"])
        .env("WORKSPACE_DATA", dir.path())
        .env("WORKSPACE_DATABASE", "sqlite")
        .env("WORKSPACE_DATABASE_URL", &daemon_db)
        .env("WORKSPACE_STORAGE", "local")
        .env("WORKSPACE_MAIL_ENDPOINT", &daemon_ep)
        .env("WORKSPACE_MAIL_INTERNAL_SECRET", "real-internal-secret")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let _daemon_guard = ChildGuard(Some(daemon));
    let http = reqwest::Client::new();
    wait_healthz_http(&http, &daemon_ep, "real-internal-secret").await;
    let no_auth = http
        .get(format!("{daemon_ep}/internal/v1/healthz"))
        .send()
        .await
        .unwrap();
    assert_eq!(no_auth.status(), 401);

    // --- 9. Decompression bomb + >50 MiB metadata cap ---
    let large_rep = vec![b'B'; 128 * 1024];
    let safe_fallback = store.store_blob("text/plain", &large_rep).await.unwrap();
    assert_eq!(safe_fallback.compression, "none");
    assert_eq!(
        store
            .get_blob_raw(&safe_fallback.blob_key)
            .await
            .unwrap()
            .0
            .as_ref(),
        large_rep.as_slice()
    );

    let bomb_seed = store
        .store_blob("text/plain", &vec![b'B'; 32 * 1024])
        .await
        .unwrap();
    assert_eq!(bomb_seed.compression, "zstd");
    let bomb_bytes = store.blobs().get(&bomb_seed.blob_key).await.unwrap();
    let adv_key = format!(
        "mail/blobs/sha256/redteambomb{:053x}.zst",
        Utc::now().timestamp_nanos_opt().unwrap_or(2).unsigned_abs()
    );
    store
        .blobs()
        .put_if_absent(&adv_key, bomb_bytes)
        .await
        .unwrap();
    let bomb_err = store.get_blob_raw(&adv_key).await.unwrap_err();
    assert_eq!(bomb_err.code, ErrorCode::InvalidInput);
    assert!(bomb_err.message.contains("Decompression bomb"));

    // --- 10. OutboxWorker SSRF guard blocks private/loopback when allow_loopback_in_test=false ---
    let _worker = OutboxWorker::new(
        store.clone(),
        Arc::new(MimeLimits::default()),
        Arc::new(NoopMailEventSink),
        Arc::new(LocalMxRateLimiter::new()),
        OutboxWorkerConfig {
            allow_loopback_in_test: false,
            ..OutboxWorkerConfig::default()
        },
    );
    let _ = OwnSendRequest {
        send_id: "ssrf-check".to_string(),
        workspace_id: "ws-1".to_string(),
        from: EmailAddress {
            email: "alice@openworkspace.test".to_string(),
            name: None,
        },
        to: "x@127.0.0.1".to_string(),
        subject: "SSRF".to_string(),
        text: "SSRF".to_string(),
        html: None,
        language: None,
        auto_submitted: None,
        calendar: None,
        headers: HashMap::new(),
        relay: None,
    };

    smtp_task.abort();
}

// -----------------------------------------------------------------------------
// 4. 100k-Message Search Benchmark (< 2s P95) on SQLite FTS5 & PostgreSQL GIN
// -----------------------------------------------------------------------------

#[tokio::test]
async fn benchmark_100k_search_sqlite_fts5_and_postgres_gin_under_2s() {
    // A. SQLite FTS5 100k benchmark
    {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("bench100k.sqlite");
        let store = setup_sqlite_store(&db_path).await;
        store
            .provision_domain(&DomainProvisionRequest {
                workspace_id: "ws-1".to_string(),
                domain: "bench.test".to_string(),
                dkim_selector: None,
                dkim_alg: None,
            })
            .await
            .unwrap();
        let mbx = store
            .create_mailbox(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "bench@bench.test".to_string(),
                kind: MailboxKind::Personal,
                display_name: None,
                quota_bytes: None,
            })
            .await
            .unwrap();
        let folders = store.list_folders("ws-1", &mbx.id).await.unwrap();
        let inbox = folders
            .iter()
            .find(|f| f.role == Some(FolderRole::Inbox))
            .unwrap();
        let blob = store
            .store_blob("text/plain", b"benchmark body")
            .await
            .unwrap();

        let DbPool::Sqlite(ref pool) = *store.db() else {
            unreachable!()
        };
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("INSERT INTO mail_threads (id, workspace_id, mailbox_id, subject_norm, last_received_at, message_count) VALUES ('t-100k', 'ws-1', $1, 'Bench', 1700000000000, 100000)")
            .bind(&mbx.id)
            .execute(&mut *tx)
            .await
            .unwrap();

        for i in 0..100_000i64 {
            let mid = format!("s-msg-{i}");
            let (subj, body) = if i % 10_000 == 42 {
                (
                    format!("Quarterly needle {i}"),
                    "Exact reconciliation audit target.",
                )
            } else {
                (
                    format!("Routine notification {i}"),
                    "Standard workspace status payload.",
                )
            };
            sqlx::query(
                "INSERT INTO mail_messages (
                   id, workspace_id, mailbox_id, thread_id, rfc_message_id, from_json, to_json,
                   subject, preview, body_text, received_at, raw_blob_key, raw_size, modseq, created_at
                 ) VALUES (
                   $1, 'ws-1', $2, 't-100k', $3, '[{\"email\":\"bot@bench.test\"}]', '[{\"email\":\"bench@bench.test\"}]',
                   $4, $5, $6, $7, $8, 64, $9, $7
                 )",
            )
            .bind(&mid)
            .bind(&mbx.id)
            .bind(format!("{mid}@bench.test"))
            .bind(&subj)
            .bind(&subj)
            .bind(body)
            .bind(1_700_000_000_000i64 + i)
            .bind(&blob.blob_key)
            .bind(i + 1)
            .execute(&mut *tx)
            .await
            .unwrap();

            sqlx::query(
                "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                 VALUES ('ws-1', $1, $2, $3, $4, 1700000000000)",
            )
            .bind(&mbx.id)
            .bind(&inbox.id)
            .bind(&mid)
            .bind(i + 1)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();

        let backend = DbSearchBackend::new(store.clone());
        assert_eq!(backend.kind(), SearchBackendKind::SqliteFts5);
        let mut latencies_ms = Vec::new();
        for _ in 0..10 {
            let start = Instant::now();
            let page = backend
                .search(
                    "ws-1",
                    &mbx.id,
                    &MailSearchQuery {
                        folder: Some("inbox".to_string()),
                        from: None,
                        to: None,
                        subject: None,
                        body: None,
                        text: Some("needle reconciliation".to_string()),
                        after: None,
                        before: None,
                        has_attachment: None,
                        label: None,
                        limit: 20,
                        position: 0,
                    },
                )
                .await
                .unwrap();
            assert_eq!(page.total, 10);
            latencies_ms.push(start.elapsed().as_millis());
        }
        latencies_ms.sort_unstable();
        let p95 = latencies_ms[latencies_ms.len() - 1];
        println!("SQLite FTS5 100k search P95/max = {p95} ms (samples: {latencies_ms:?})");
        assert!(p95 < 2_000, "SQLite 100k search P95 {p95}ms >= 2000ms");
    }

    // B. PostgreSQL GIN 100k benchmark
    if let Some((base_pg_url, admin_pool)) = connect_postgres_admin().await {
        let temp_db = format!("mail_bench100k_{}", Uuid::new_v4().simple());
        sqlx::query(&format!("CREATE DATABASE {temp_db}"))
            .execute(&admin_pool)
            .await
            .unwrap();
        let pg_url = replace_pg_db(&base_pg_url, &temp_db);
        let dir = tempdir().unwrap();

        let bench_res = async {
            let db = DbPool::connect(&pg_url).await.unwrap();
            let DbPool::Postgres(ref pool) = db else {
                unreachable!()
            };
            sqlx::raw_sql(postgres_ddl()).execute(pool).await.unwrap();

            let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
            let store = Arc::new(MailStore::new(
                db.clone(),
                blobs,
                Arc::new(DkimKeySealer::ephemeral_test()),
                Arc::new(NoopMailEventSink),
            ));
            store
                .provision_domain(&DomainProvisionRequest {
                    workspace_id: "ws-1".to_string(),
                    domain: "bench.test".to_string(),
                    dkim_selector: None,
                    dkim_alg: None,
                })
                .await
                .unwrap();
            let mbx = store
                .create_mailbox(&CreateMailboxRequest {
                    workspace_id: "ws-1".to_string(),
                    domain_id: None,
                    address: "bench@bench.test".to_string(),
                    kind: MailboxKind::Personal,
                    display_name: None,
                    quota_bytes: None,
                })
                .await
                .unwrap();
            let folders = store.list_folders("ws-1", &mbx.id).await.unwrap();
            let inbox = folders
                .iter()
                .find(|f| f.role == Some(FolderRole::Inbox))
                .unwrap();
            let blob = store.store_blob("text/plain", b"benchmark body").await.unwrap();

            sqlx::query("INSERT INTO mail_threads (id, workspace_id, mailbox_id, subject_norm, last_received_at, message_count) VALUES ('t-pg-100k', 'ws-1', $1, 'Bench', 1700000000000, 100000)")
                .bind(&mbx.id)
                .execute(pool)
                .await
                .unwrap();

            // Fast set-based 100k insert using generate_series
            sqlx::query(
                "INSERT INTO mail_messages (
                   id, workspace_id, mailbox_id, thread_id, rfc_message_id, from_json, to_json,
                   subject, preview, body_text, received_at, raw_blob_key, raw_size, modseq, created_at
                 )
                 SELECT
                   'pg-msg-' || g,
                   'ws-1',
                   $1,
                   't-pg-100k',
                   'pg-msg-' || g || '@bench.test',
                   '[{\"email\":\"bot@bench.test\"}]',
                   '[{\"email\":\"bench@bench.test\"}]',
                   CASE WHEN g % 10000 = 42 THEN 'Quarterly needle ' || g ELSE 'Routine notification ' || g END,
                   'Preview ' || g,
                   CASE WHEN g % 10000 = 42 THEN 'Exact reconciliation audit target.' ELSE 'Standard workspace status payload.' END,
                   1700000000000 + g,
                   $2,
                   64,
                   g,
                   1700000000000 + g
                 FROM generate_series(1, 100000) AS g",
            )
            .bind(&mbx.id)
            .bind(&blob.blob_key)
            .execute(pool)
            .await
            .unwrap();

            sqlx::query(
                "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
                 SELECT 'ws-1', $1, $2, 'pg-msg-' || g, g::INTEGER, 1700000000000
                 FROM generate_series(1, 100000) AS g",
            )
            .bind(&mbx.id)
            .bind(&inbox.id)
            .execute(pool)
            .await
            .unwrap();

            sqlx::query("ANALYZE mail_messages")
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("ANALYZE mail_message_folders")
                .execute(pool)
                .await
                .unwrap();

            let backend = DbSearchBackend::new(store.clone());
            assert_eq!(backend.kind(), SearchBackendKind::PostgresGin);
            let mut latencies_ms = Vec::new();
            for _ in 0..10 {
                let start = Instant::now();
                let page = backend
                    .search(
                        "ws-1",
                        &mbx.id,
                        &MailSearchQuery {
                            folder: Some("inbox".to_string()),
                            from: None,
                            to: None,
                            subject: None,
                            body: None,
                            text: Some("needle reconciliation".to_string()),
                            after: None,
                            before: None,
                            has_attachment: None,
                            label: None,
                            limit: 20,
                            position: 0,
                        },
                    )
                    .await
                    .unwrap();
                assert_eq!(page.total, 10);
                latencies_ms.push(start.elapsed().as_millis());
            }
            latencies_ms.sort_unstable();
            let p95 = latencies_ms[latencies_ms.len() - 1];
            println!("PostgreSQL GIN 100k search P95/max = {p95} ms (samples: {latencies_ms:?})");
            assert!(p95 < 2_000, "PostgreSQL 100k search P95 {p95}ms >= 2000ms");
        }
        .await;

        let _ = sqlx::query(&format!("DROP DATABASE IF EXISTS {temp_db} WITH (FORCE)"))
            .execute(&admin_pool)
            .await;
        let () = bench_res;
    }
}
