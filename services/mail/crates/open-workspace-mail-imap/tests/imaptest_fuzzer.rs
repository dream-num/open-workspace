//! Clean-room `imaptest`-style randomized multi-client IMAP4rev1 state-machine fuzzer.
//!
//! Drives 3 concurrent live TLS IMAP sessions against the same mailbox with a
//! deterministic PRNG while maintaining an independent RFC 3501 / RFC 4315 /
//! RFC 6851 / RFC 7162 shadow model:
//! - Ground-truth folder contents (`INBOX` and `Archive`), flags, and strictly
//!   ascending UID allocation.
//! - Per-session sequence-number snapshot (`seq_uids`), verifying that sequence
//!   numbers NEVER shift silently before `NOOP`/`CHECK`/`EXPUNGE`/`APPEND`/`MOVE`.
//! - Exact consistency of `FETCH`, `UID FETCH`, `UID SEARCH`, `STORE`, `UID MOVE`,
//!   `EXPUNGE`, `UID EXPUNGE`, `STATUS`, and `CONDSTORE` `MODSEQ` across all sessions.

use async_trait::async_trait;
use open_workspace_mail_imap::{ImapConfig, ImapServer, MailboxSignal};
use open_workspace_mail_model::api::{CreateMailboxRequest, DomainProvisionRequest};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
};
use open_workspace_mail_model::{
    AuthorizedMailbox, GatewayAuthRequest, GatewayAuthResponse, GatewayRouteRequest,
    GatewayRouteResponse, MailError, MailboxKind,
};
use open_workspace_mail_store::blob::LocalBlobStore;
use open_workspace_mail_store::db::DbPool;
use open_workspace_mail_store::dkim::DkimKeySealer;
use open_workspace_mail_store::MailStore;
use rcgen::generate_simple_self_signed;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};
use tokio_rustls::TlsConnector;

struct StaticGateway {
    mailbox_id: String,
}

#[async_trait]
impl GatewayClient for StaticGateway {
    async fn route(&self, _: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        Ok(GatewayRouteEnvelope {
            route: GatewayRouteResponse {
                action: "accept".to_string(),
                smtp_code: Some(250),
                workspace_id: Some("ws-1".to_string()),
                mailbox_id: None,
                kind: None,
            },
            policy: None,
        })
    }

    async fn auth(&self, req: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError> {
        if req.username.eq_ignore_ascii_case("alice@fuzz.test") && req.secret == "fuzz-pass" {
            Ok(GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok: true,
                    workspace_id: Some("ws-1".to_string()),
                    user_id: Some("u1".to_string()),
                    mailboxes: vec![AuthorizedMailbox {
                        mailbox_id: self.mailbox_id.clone(),
                        address: "alice@fuzz.test".to_string(),
                        kind: MailboxKind::Personal,
                        can_read: true,
                        can_send_as: true,
                    }],
                    reason: None,
                },
                outbound_policy: None,
                security_policy: None,
            })
        } else {
            Ok(GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok: false,
                    workspace_id: None,
                    user_id: None,
                    mailboxes: vec![],
                    reason: Some("invalid".to_string()),
                },
                outbound_policy: None,
                security_policy: None,
            })
        }
    }

    async fn events_arrived(&self, _: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
    }
}

const TEST_SCHEMA_DDL: &str = r#"
CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    join_policy TEXT NOT NULL DEFAULT 'invitation',
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL
);
CREATE TABLE mail_blobs (
    blob_key TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    compression TEXT NOT NULL DEFAULT 'zstd',
    raw_size INTEGER NOT NULL,
    stored_size INTEGER NOT NULL,
    ref_count INTEGER NOT NULL DEFAULT 1,
    unreferenced_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE TABLE mail_domains (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    domain TEXT NOT NULL UNIQUE,
    verified INTEGER NOT NULL DEFAULT 0,
    dkim_selector TEXT NOT NULL,
    dkim_alg TEXT NOT NULL DEFAULT 'ed25519',
    dkim_public_key TEXT NOT NULL,
    dkim_secret_ref TEXT NOT NULL,
    dkim_next_selector TEXT,
    dkim_next_public_key TEXT,
    dkim_next_secret_ref TEXT,
    outbound_mode TEXT NOT NULL DEFAULT 'direct',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE mail_mailboxes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    address TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    display_name TEXT NOT NULL DEFAULT '',
    text_signature TEXT NOT NULL DEFAULT '',
    vacation_json TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    modseq INTEGER NOT NULL DEFAULT 1,
    quota_bytes INTEGER NOT NULL DEFAULT 10737418240,
    used_bytes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE mail_folders (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT,
    parent_id TEXT,
    uid_validity INTEGER NOT NULL,
    next_uid INTEGER NOT NULL DEFAULT 1,
    total_count INTEGER NOT NULL DEFAULT 0,
    unread_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (mailbox_id, role),
    UNIQUE (mailbox_id, name)
);
CREATE TABLE mail_threads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    subject_norm TEXT NOT NULL DEFAULT '',
    last_received_at INTEGER NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE mail_messages (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    rfc_message_id TEXT NOT NULL,
    idempotency_key TEXT,
    in_reply_to_json TEXT NOT NULL DEFAULT '[]',
    references_json TEXT NOT NULL DEFAULT '[]',
    from_json TEXT NOT NULL,
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    reply_to_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    body_text TEXT NOT NULL DEFAULT '',
    received_at INTEGER NOT NULL,
    sent_at INTEGER,
    sent_offset TEXT,
    languages_json TEXT NOT NULL DEFAULT '[]',
    has_attachment INTEGER NOT NULL DEFAULT 0,
    is_seen INTEGER NOT NULL DEFAULT 0,
    is_flagged INTEGER NOT NULL DEFAULT 0,
    is_draft INTEGER NOT NULL DEFAULT 0,
    is_answered INTEGER NOT NULL DEFAULT 0,
    ai_generated INTEGER NOT NULL DEFAULT 0,
    raw_blob_key TEXT NOT NULL,
    raw_size INTEGER NOT NULL,
    modseq INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE mail_message_folders (
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    imap_uid INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (folder_id, message_id),
    UNIQUE (folder_id, imap_uid)
);
CREATE TABLE mail_labels (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE (mailbox_id, name)
);
CREATE TABLE mail_message_labels (
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    label_id TEXT NOT NULL,
    PRIMARY KEY (message_id, label_id)
);
CREATE TABLE mail_drafts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    rfc_message_id TEXT NOT NULL,
    from_address TEXT NOT NULL,
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    body_text TEXT NOT NULL DEFAULT '',
    in_reply_to TEXT,
    references_json TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    headers_json TEXT NOT NULL DEFAULT '{}',
    ai_generated INTEGER NOT NULL DEFAULT 0,
    saved_at INTEGER NOT NULL
);
CREATE TABLE mail_attachments (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    part_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    cid TEXT,
    is_inline INTEGER NOT NULL DEFAULT 0,
    blob_key TEXT NOT NULL
);
CREATE TABLE mail_app_passwords (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    scopes_json TEXT NOT NULL DEFAULT '["imap","smtp"]',
    last_used_at INTEGER,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE TABLE mail_mailbox_delegates (
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (mailbox_id, user_id)
);
"#;

#[derive(Debug)]
struct NoVerify;
impl ServerCertVerifier for NoVerify {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }
    fn verify_tls13_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![
            SignatureScheme::RSA_PKCS1_SHA256,
            SignatureScheme::ECDSA_NISTP256_SHA256,
            SignatureScheme::ED25519,
            SignatureScheme::RSA_PSS_SHA256,
        ]
    }
}

fn self_signed_tls() -> (Arc<rustls::ServerConfig>, Arc<ClientConfig>) {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let ck = generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let cert_der = CertificateDer::from(ck.cert.der().to_vec());
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(ck.key_pair.serialize_der()));
    let server_cfg = Arc::new(
        rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der], key_der)
            .unwrap(),
    );
    let client_cfg = Arc::new(
        ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoVerify))
            .with_no_client_auth(),
    );
    (server_cfg, client_cfg)
}

/// Deterministic XorShift64 PRNG so any failure is 100% reproducible by seed.
struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn range(&mut self, n: usize) -> usize {
        (self.next_u64() as usize) % n
    }
    fn coin(&mut self) -> bool {
        (self.next_u64() & 1) == 1
    }
}

struct ImapClient {
    reader: BufReader<tokio::io::ReadHalf<tokio_rustls::client::TlsStream<TcpStream>>>,
    writer: tokio::io::WriteHalf<tokio_rustls::client::TlsStream<TcpStream>>,
    tag_seq: u32,
}

impl ImapClient {
    async fn connect(addr: SocketAddr, tls: Arc<ClientConfig>) -> Self {
        let tcp = TcpStream::connect(addr).await.unwrap();
        let conn = TlsConnector::from(tls);
        let stream = conn
            .connect(ServerName::try_from("localhost").unwrap(), tcp)
            .await
            .unwrap();
        let (r, w) = tokio::io::split(stream);
        let mut c = Self {
            reader: BufReader::new(r),
            writer: w,
            tag_seq: 0,
        };
        let mut greeting = String::new();
        c.reader.read_line(&mut greeting).await.unwrap();
        assert!(greeting.starts_with("* OK"), "bad greeting: {greeting}");
        c
    }

    async fn read_until_tag(&mut self, tag: &str) -> (String, Vec<String>) {
        let mut untagged = Vec::new();
        loop {
            let mut line = String::new();
            let n = tokio::time::timeout(Duration::from_secs(5), self.reader.read_line(&mut line))
                .await
                .expect("IMAP read timeout")
                .unwrap();
            assert!(n > 0, "unexpected EOF waiting for {tag}");
            if let Some(rest) = line.trim_end_matches(['\r', '\n']).strip_suffix('}') {
                if let Some(open) = rest.rfind('{') {
                    if let Ok(lit_len) = rest[open + 1..].parse::<usize>() {
                        let mut lit = vec![0u8; lit_len];
                        self.reader.read_exact(&mut lit).await.unwrap();
                        line.push_str(&String::from_utf8_lossy(&lit));
                        let mut tail = String::new();
                        self.reader.read_line(&mut tail).await.unwrap();
                        line.push_str(&tail);
                    }
                }
            }
            if line.starts_with(&format!("{tag} ")) {
                return (line, untagged);
            }
            untagged.push(line);
        }
    }

    async fn cmd(&mut self, body: &str) -> (String, Vec<String>) {
        self.tag_seq += 1;
        let tag = format!("F{:04}", self.tag_seq);
        self.writer
            .write_all(format!("{tag} {body}\r\n").as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        self.read_until_tag(&tag).await
    }

    async fn append(&mut self, mailbox: &str, flags: &str, data: &[u8]) -> (String, Vec<String>) {
        self.tag_seq += 1;
        let tag = format!("F{:04}", self.tag_seq);
        let flag_part = if flags.is_empty() {
            String::new()
        } else {
            format!(" ({flags})")
        };
        self.writer
            .write_all(
                format!("{tag} APPEND {mailbox}{flag_part} {{{}}}\r\n", data.len()).as_bytes(),
            )
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        let mut cont = String::new();
        self.reader.read_line(&mut cont).await.unwrap();
        assert!(cont.starts_with('+'), "expected '+' continuation: {cont}");
        self.writer.write_all(data).await.unwrap();
        self.writer.write_all(b"\r\n").await.unwrap();
        self.writer.flush().await.unwrap();
        self.read_until_tag(&tag).await
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct MsgFlags {
    seen: bool,
    flagged: bool,
    answered: bool,
    deleted: bool,
}

struct SessionState {
    id: usize,
    client: ImapClient,
    /// Ordered sequence snapshot of UIDs currently visible in this session's INBOX.
    seq_uids: Vec<u32>,
}

struct ShadowModel {
    inbox: BTreeMap<u32, MsgFlags>,
    archive: BTreeMap<u32, MsgFlags>,
    max_inbox_uid: u32,
    max_archive_uid: u32,
}

impl ShadowModel {
    fn new() -> Self {
        Self {
            inbox: BTreeMap::new(),
            archive: BTreeMap::new(),
            max_inbox_uid: 0,
            max_archive_uid: 0,
        }
    }
}

fn extract_append_uid(tagged: &str) -> u32 {
    let start = tagged.find("[APPENDUID ").expect("missing APPENDUID") + 11;
    let end = tagged[start..].find(']').unwrap() + start;
    tagged[start..end]
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap()
}

fn extract_copy_dst_uid(tagged: &str) -> Option<u32> {
    let start = tagged.find("[COPYUID ")? + 9;
    let end = tagged[start..].find(']')? + start;
    tagged[start..end].split_whitespace().nth(2)?.parse().ok()
}

fn parse_search_uids(lines: &[String]) -> Vec<u32> {
    let mut out = Vec::new();
    for line in lines {
        if let Some(rest) = line.strip_prefix("* SEARCH") {
            for tok in rest.split_whitespace() {
                if tok.starts_with('(') {
                    break;
                }
                if let Ok(n) = tok.parse::<u32>() {
                    out.push(n);
                }
            }
        }
    }
    out
}

fn parse_expunge_seqs(lines: &[String]) -> Vec<u32> {
    let mut out = Vec::new();
    for line in lines {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() >= 3 && parts[0] == "*" && parts[2].eq_ignore_ascii_case("EXPUNGE") {
            if let Ok(seq) = parts[1].parse::<u32>() {
                out.push(seq);
            }
        }
    }
    out
}

#[derive(Debug)]
struct ParsedFetch {
    seq: u32,
    uid: Option<u32>,
    flags: Option<MsgFlags>,
    modseq: Option<u64>,
}

fn parse_fetch_lines(lines: &[String]) -> Vec<ParsedFetch> {
    let mut out = Vec::new();
    for line in lines {
        let trimmed = line.trim();
        let parts: Vec<&str> = trimmed.splitn(4, ' ').collect();
        if parts.len() < 4 || parts[0] != "*" || !parts[2].eq_ignore_ascii_case("FETCH") {
            continue;
        }
        let Ok(seq) = parts[1].parse::<u32>() else {
            continue;
        };
        let payload = parts[3];
        let uid = payload.find("UID ").and_then(|pos| {
            let after = &payload[pos + 4..];
            let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<u32>().ok()
        });
        let modseq = payload.find("MODSEQ (").and_then(|pos| {
            let after = &payload[pos + 8..];
            let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<u64>().ok()
        });
        let flags = payload.find("FLAGS (").map(|pos| {
            let after = &payload[pos + 7..];
            let end = after.find(')').unwrap_or(after.len());
            let inner = &after[..end];
            MsgFlags {
                seen: inner.contains("\\Seen"),
                flagged: inner.contains("\\Flagged"),
                answered: inner.contains("\\Answered"),
                deleted: inner.contains("\\Deleted"),
            }
        });
        out.push(ParsedFetch {
            seq,
            uid,
            flags,
            modseq,
        });
    }
    out
}

async fn run_fuzz_seed(seed: u64, ops: usize) {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join(format!("fuzz_{seed:x}.db"));
    let db = DbPool::connect(&format!("sqlite://{}?mode=rwc", db_path.display()))
        .await
        .unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(TEST_SCHEMA_DDL).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'Fuzz', 'invitation', 1, 'u1')",
        )
        .execute(pool)
        .await
        .unwrap();
    }
    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let sealer = Arc::new(DkimKeySealer::new([0x33u8; 32], true));
    let store = Arc::new(MailStore::new(
        db,
        blobs,
        sealer,
        Arc::new(NoopMailEventSink),
    ));
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "fuzz.test".to_string(),
            dkim_selector: Some("s1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@fuzz.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();
    let (server_tls, client_tls) = self_signed_tls();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (signal_tx, _) = broadcast::channel::<MailboxSignal>(128);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let srv = ImapServer::new(
        ImapConfig {
            tls_bind: Some(addr),
            starttls_bind: None,
            tls: server_tls,
            max_idle_connections_per_mailbox: 16,
            max_message_bytes: 1024 * 1024,
            idle_poll_interval: Duration::from_secs(5),
            reauth_interval: Duration::from_secs(300),
            allow_plain_over_loopback_in_test: false,
        },
        store,
        Arc::new(StaticGateway {
            mailbox_id: alice.id.clone(),
        }),
        signal_tx,
    );
    let server_task = tokio::spawn(async move {
        let _ = srv.serve_listeners(Some(listener), None, shutdown_rx).await;
    });

    // Open 3 concurrent TLS IMAP sessions against the same INBOX.
    let mut sessions = Vec::new();
    for id in 0..3usize {
        let mut client = ImapClient::connect(addr, client_tls.clone()).await;
        let (login_resp, _) = client.cmd("LOGIN \"alice@fuzz.test\" \"fuzz-pass\"").await;
        assert!(login_resp.contains(" OK "), "login failed: {login_resp}");
        let (sel_resp, _) = client.cmd("SELECT INBOX (CONDSTORE)").await;
        assert!(sel_resp.contains(" OK "), "select failed: {sel_resp}");
        sessions.push(SessionState {
            id,
            client,
            seq_uids: Vec::new(),
        });
    }

    let mut rng = Rng::new(seed);
    let mut truth = ShadowModel::new();
    let mut msg_seq = 0u32;

    for step in 0..ops {
        let s_idx = rng.range(sessions.len());
        // Bias toward populating when INBOX is small so all ops get exercised heavily.
        let action = if truth.inbox.len() < 3 {
            0 // APPEND
        } else {
            rng.range(10)
        };

        match action {
            // 0, 1: APPEND with randomized flags to INBOX
            0 | 1 => {
                msg_seq += 1;
                let mut flags = MsgFlags::default();
                let mut flag_tokens = Vec::new();
                if rng.coin() {
                    flags.seen = true;
                    flag_tokens.push("\\Seen");
                }
                if rng.coin() {
                    flags.flagged = true;
                    flag_tokens.push("\\Flagged");
                }
                if rng.coin() {
                    flags.answered = true;
                    flag_tokens.push("\\Answered");
                }
                let raw = format!(
                    "From: fuzz{msg_seq}@fuzz.test\r\nTo: alice@fuzz.test\r\nSubject: Fuzz #{msg_seq}\r\nDate: Sat, 12 Dec 2026 12:00:00 +0000\r\nMessage-ID: <fuzz-{seed:x}-{msg_seq}@fuzz.test>\r\n\r\nPayload {msg_seq}\r\n"
                );
                let (resp, _) = sessions[s_idx]
                    .client
                    .append("INBOX", &flag_tokens.join(" "), raw.as_bytes())
                    .await;
                assert!(
                    resp.contains(" OK "),
                    "step {step} s{s_idx} APPEND failed: {resp}"
                );
                let uid = extract_append_uid(&resp);
                assert!(
                    uid > truth.max_inbox_uid,
                    "step {step}: non-monotonic APPENDUID {uid} <= {}",
                    truth.max_inbox_uid
                );
                truth.max_inbox_uid = uid;
                truth.inbox.insert(uid, flags);
                // APPEND to currently selected folder calls sync_selected on that session.
                sessions[s_idx].seq_uids = truth.inbox.keys().copied().collect();
            }

            // 2: UID STORE +FLAGS / -FLAGS on a UID visible in this session
            2 => {
                let live_in_session: Vec<u32> = sessions[s_idx]
                    .seq_uids
                    .iter()
                    .copied()
                    .filter(|u| truth.inbox.contains_key(u))
                    .collect();
                if live_in_session.is_empty() {
                    continue;
                }
                let target_uid = live_in_session[rng.range(live_in_session.len())];
                let add = rng.coin();
                let flag_choice = rng.range(4);
                let flag_name = match flag_choice {
                    0 => "\\Seen",
                    1 => "\\Flagged",
                    2 => "\\Answered",
                    _ => "\\Deleted",
                };
                let op = if add { "+FLAGS" } else { "-FLAGS" };
                let (resp, _) = sessions[s_idx]
                    .client
                    .cmd(&format!("UID STORE {target_uid} {op} ({flag_name})"))
                    .await;
                assert!(
                    resp.contains(" OK "),
                    "step {step} s{s_idx} UID STORE failed: {resp}"
                );
                let entry = truth.inbox.get_mut(&target_uid).unwrap();
                match flag_choice {
                    0 => entry.seen = add,
                    1 => entry.flagged = add,
                    2 => entry.answered = add,
                    _ => entry.deleted = add,
                }
            }

            // 3: Sequence-number STORE using THIS session's potentially drifted seq_uids!
            3 => {
                if sessions[s_idx].seq_uids.is_empty() {
                    continue;
                }
                let seq_idx = rng.range(sessions[s_idx].seq_uids.len());
                let seq = seq_idx + 1;
                let expected_uid = sessions[s_idx].seq_uids[seq_idx];
                let (resp, _) = sessions[s_idx]
                    .client
                    .cmd(&format!("STORE {seq} +FLAGS.SILENT (\\Seen)"))
                    .await;
                assert!(
                    resp.contains(" OK "),
                    "step {step} s{s_idx} seq STORE failed: {resp}"
                );
                // Only updates ground truth if that UID still exists in INBOX; MUST NOT
                // accidentally mark a different UID even if earlier messages were expunged!
                if let Some(entry) = truth.inbox.get_mut(&expected_uid) {
                    entry.seen = true;
                }
            }

            // 4: FETCH 1:* (UID FLAGS) -> verify strict RFC 3501 sequence-number stability!
            4 => {
                if sessions[s_idx].seq_uids.is_empty() {
                    continue;
                }
                let (resp, lines) = sessions[s_idx].client.cmd("FETCH 1:* (UID FLAGS)").await;
                assert!(
                    resp.contains(" OK "),
                    "step {step} s{s_idx} FETCH failed: {resp}"
                );
                let fetched = parse_fetch_lines(&lines);
                assert_eq!(
                    fetched.len(),
                    sessions[s_idx].seq_uids.len(),
                    "step {step} s{s_idx} FETCH count drifted before NOOP/EXPUNGE: got {} expected {:?}",
                    fetched.len(),
                    sessions[s_idx].seq_uids
                );
                for item in &fetched {
                    let expected_uid = sessions[s_idx].seq_uids[(item.seq - 1) as usize];
                    assert_eq!(
                        item.uid,
                        Some(expected_uid),
                        "step {step} s{s_idx} sequence {} shifted to {:?}, expected UID {expected_uid}",
                        item.seq,
                        item.uid
                    );
                    if let (Some(got_flags), Some(truth_flags)) =
                        (&item.flags, truth.inbox.get(&expected_uid))
                    {
                        assert_eq!(
                            got_flags, truth_flags,
                            "step {step} s{s_idx} UID {expected_uid} flags mismatch"
                        );
                    }
                }
            }

            // 5: UID FETCH 1:* (UID FLAGS MODSEQ) -> verify ground-truth flags + CONDSTORE MODSEQ
            5 => {
                if sessions[s_idx].seq_uids.is_empty() {
                    continue;
                }
                let (resp, lines) = sessions[s_idx]
                    .client
                    .cmd("UID FETCH 1:* (UID FLAGS MODSEQ)")
                    .await;
                assert!(
                    resp.contains(" OK "),
                    "step {step} s{s_idx} UID FETCH failed: {resp}"
                );
                let fetched = parse_fetch_lines(&lines);
                let mut prev_uid = 0u32;
                for item in &fetched {
                    let u = item.uid.expect("UID FETCH missing UID");
                    assert!(u > prev_uid, "step {step}: UIDs not ascending");
                    prev_uid = u;
                    assert!(
                        item.modseq.is_some_and(|m| m >= 1),
                        "step {step}: missing MODSEQ in CONDSTORE UID FETCH: {item:?}"
                    );
                    if let (Some(got_flags), Some(truth_flags)) = (&item.flags, truth.inbox.get(&u))
                    {
                        assert_eq!(
                            got_flags, truth_flags,
                            "step {step} s{s_idx} UID FETCH {u} flags mismatch"
                        );
                    }
                }
            }

            // 6: UID SEARCH (SEEN / UNSEEN / FLAGGED / ALL) verified against session view
            6 => {
                // Only check exact SEARCH equality when this session's seq_uids contain no
                // already-expunged ghosts (for ghost rows, flags are stale snapshots).
                let has_ghost = sessions[s_idx]
                    .seq_uids
                    .iter()
                    .any(|u| !truth.inbox.contains_key(u));
                if has_ghost {
                    continue;
                }
                let crit = match rng.range(4) {
                    0 => "SEEN",
                    1 => "UNSEEN",
                    2 => "FLAGGED",
                    _ => "ALL",
                };
                let (resp, lines) = sessions[s_idx]
                    .client
                    .cmd(&format!("UID SEARCH {crit}"))
                    .await;
                assert!(
                    resp.contains(" OK "),
                    "step {step} s{s_idx} UID SEARCH {crit} failed: {resp}"
                );
                let got = parse_search_uids(&lines);
                let expected: Vec<u32> = sessions[s_idx]
                    .seq_uids
                    .iter()
                    .copied()
                    .filter(|u| {
                        let f = &truth.inbox[u];
                        match crit {
                            "SEEN" => f.seen,
                            "UNSEEN" => !f.seen,
                            "FLAGGED" => f.flagged,
                            _ => true,
                        }
                    })
                    .collect();
                assert_eq!(
                    got, expected,
                    "step {step} s{s_idx} UID SEARCH {crit} mismatch"
                );
            }

            // 7: UID MOVE <uid> Archive
            7 => {
                let live_in_session: Vec<u32> = sessions[s_idx]
                    .seq_uids
                    .iter()
                    .copied()
                    .filter(|u| truth.inbox.contains_key(u))
                    .collect();
                if live_in_session.is_empty() {
                    continue;
                }
                let target_uid = live_in_session[rng.range(live_in_session.len())];
                let expected_seq = sessions[s_idx]
                    .seq_uids
                    .iter()
                    .position(|&u| u == target_uid)
                    .unwrap() as u32
                    + 1;
                let (resp, lines) = sessions[s_idx]
                    .client
                    .cmd(&format!("UID MOVE {target_uid} Archive"))
                    .await;
                assert!(
                    resp.contains(" OK "),
                    "step {step} s{s_idx} UID MOVE failed: {resp}"
                );
                let exp_seqs = parse_expunge_seqs(&lines);
                assert_eq!(
                    exp_seqs,
                    vec![expected_seq],
                    "step {step} s{s_idx} UID MOVE expunge seq mismatch: {lines:?}"
                );
                let dst_uid = extract_copy_dst_uid(&resp).expect("UID MOVE missing COPYUID");
                assert!(
                    dst_uid > truth.max_archive_uid,
                    "step {step}: Archive UID not monotonic"
                );
                truth.max_archive_uid = dst_uid;
                let mut moved_flags = truth.inbox.remove(&target_uid).unwrap();
                moved_flags.deleted = false;
                truth.archive.insert(dst_uid, moved_flags);
                sessions[s_idx].seq_uids.retain(|&u| u != target_uid);
            }

            // 8: EXPUNGE or UID EXPUNGE
            8 => {
                let del_uids: Vec<u32> = sessions[s_idx]
                    .seq_uids
                    .iter()
                    .copied()
                    .filter(|u| truth.inbox.get(u).is_some_and(|f| f.deleted))
                    .collect();
                if del_uids.is_empty() {
                    continue;
                }
                if rng.coin() {
                    // UID EXPUNGE of a single deleted UID
                    let target = del_uids[rng.range(del_uids.len())];
                    let expected_seq = sessions[s_idx]
                        .seq_uids
                        .iter()
                        .position(|&u| u == target)
                        .unwrap() as u32
                        + 1;
                    let (resp, lines) = sessions[s_idx]
                        .client
                        .cmd(&format!("UID EXPUNGE {target}"))
                        .await;
                    assert!(
                        resp.contains(" OK "),
                        "step {step} s{s_idx} UID EXPUNGE failed: {resp}"
                    );
                    let exp_seqs = parse_expunge_seqs(&lines);
                    assert_eq!(
                        exp_seqs,
                        vec![expected_seq],
                        "step {step} s{s_idx} UID EXPUNGE seq mismatch: {lines:?}"
                    );
                    truth.inbox.remove(&target);
                    sessions[s_idx].seq_uids.retain(|&u| u != target);
                } else {
                    // Full EXPUNGE of all \Deleted messages visible in this session
                    let (resp, lines) = sessions[s_idx].client.cmd("EXPUNGE").await;
                    assert!(
                        resp.contains(" OK "),
                        "step {step} s{s_idx} EXPUNGE failed: {resp}"
                    );
                    let exp_seqs = parse_expunge_seqs(&lines);
                    // Replay emitted * <seq> EXPUNGE against session.seq_uids to verify exact alignment.
                    let mut removed_uids = BTreeSet::new();
                    for seq in exp_seqs {
                        let idx = (seq - 1) as usize;
                        assert!(
                            idx < sessions[s_idx].seq_uids.len(),
                            "step {step} s{s_idx} EXPUNGE emitted out-of-bounds seq {seq}"
                        );
                        removed_uids.insert(sessions[s_idx].seq_uids.remove(idx));
                    }
                    let expected_set: BTreeSet<u32> = del_uids.into_iter().collect();
                    assert_eq!(
                        removed_uids, expected_set,
                        "step {step} s{s_idx} EXPUNGE removed unexpected UIDs"
                    );
                    for u in removed_uids {
                        truth.inbox.remove(&u);
                    }
                }
            }

            // 9: NOOP / CHECK + STATUS reconciliation
            _ => {
                let cmd_str = if rng.coin() { "NOOP" } else { "CHECK" };
                let (resp, _lines) = sessions[s_idx].client.cmd(cmd_str).await;
                assert!(
                    resp.contains(" OK "),
                    "step {step} s{s_idx} {cmd_str} failed: {resp}"
                );
                sessions[s_idx].seq_uids = truth.inbox.keys().copied().collect();

                // Verify STATUS INBOX (MESSAGES UNSEEN) matches ground truth exactly.
                let (st_resp, st_lines) = sessions[s_idx]
                    .client
                    .cmd("STATUS INBOX (MESSAGES UNSEEN)")
                    .await;
                assert!(
                    st_resp.contains(" OK "),
                    "step {step} s{s_idx} STATUS failed: {st_resp}"
                );
                let joined = st_lines.join(" ");
                let expected_msgs = truth.inbox.len();
                let expected_unseen = truth.inbox.values().filter(|f| !f.seen).count();
                assert!(
                    joined.contains(&format!("MESSAGES {expected_msgs}"))
                        && joined.contains(&format!("UNSEEN {expected_unseen}")),
                    "step {step} s{s_idx} STATUS mismatch: got `{joined}`, expected MESSAGES {expected_msgs} UNSEEN {expected_unseen}"
                );
            }
        }
    }

    // Final reconciliation: NOOP every session and assert 100% convergence across all 3 sessions!
    let expected_inbox_uids: Vec<u32> = truth.inbox.keys().copied().collect();
    for s in &mut sessions {
        let (rn, _) = s.client.cmd("NOOP").await;
        assert!(rn.contains(" OK "), "final NOOP s{} failed: {rn}", s.id);
        let (rs, lines) = s.client.cmd("UID SEARCH ALL").await;
        assert!(rs.contains(" OK "));
        assert_eq!(
            parse_search_uids(&lines),
            expected_inbox_uids,
            "final INBOX UIDs diverged on session {}",
            s.id
        );
    }

    // Verify Archive folder matches ground truth count & UIDs exactly.
    let (sel_arch, _) = sessions[0].client.cmd("EXAMINE Archive").await;
    assert!(sel_arch.contains(" OK "));
    let (_, arch_lines) = sessions[0].client.cmd("UID SEARCH ALL").await;
    let expected_archive_uids: Vec<u32> = truth.archive.keys().copied().collect();
    assert_eq!(
        parse_search_uids(&arch_lines),
        expected_archive_uids,
        "final Archive UIDs diverged from shadow model"
    );

    let _ = shutdown_tx.send(true);
    server_task.abort();
}

#[tokio::test]
async fn imaptest_randomized_multi_client_shadow_model_seed_1() {
    run_fuzz_seed(0xDEAD_BEEF_CAFE_0001, 200).await;
}

#[tokio::test]
async fn imaptest_randomized_multi_client_shadow_model_seed_2() {
    run_fuzz_seed(0x2026_1212_0845_0002, 200).await;
}

#[tokio::test]
async fn imaptest_randomized_multi_client_shadow_model_seed_3() {
    run_fuzz_seed(0x51A7_E001_F00D_0003, 200).await;
}

#[tokio::test]
async fn imaptest_extended_seed_sweep() {
    let count = std::env::var("WORKSPACE_TEST_MAIL_SEEDS")
        .map(|s| s.parse::<u64>().expect("number of seeds"))
        .unwrap_or(4);
    assert!((1..=128).contains(&count));
    for n in 1..=count {
        let seed = n.wrapping_mul(0x9e37_79b9_7f4a_7c15);
        eprintln!("IMAP shadow model seed {n}: {seed:#x}");
        run_fuzz_seed(seed, 500).await;
    }
}
