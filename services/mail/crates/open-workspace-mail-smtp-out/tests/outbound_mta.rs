use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use mail_auth::dkim::DomainKey;
use mail_auth::dns::cache::{DnsCache, ResolverCache};
use mail_auth::dns::TxtRecordParser;
use mail_auth::{
    AuthenticatedMessage, DkimResult, MessageAuthenticator, Mx, Negative, Parameters, RecordSet,
    TxtRecord,
};
use open_workspace_mail_mime::{parse_dsn, parse_rfc5322, MimeLimits};
use open_workspace_mail_model::api::{
    CreateMailboxRequest, DkimRotateRequest, DomainProvisionRequest, OutboundRelayOverride,
    OwnSendRequest,
};
use open_workspace_mail_model::bus::{ArrivedEvent, ModseqEvent, QueueWakeEvent};
use open_workspace_mail_model::events::{LocalMxRateLimiter, MailEventSink};
use open_workspace_mail_model::{
    DeliveryStatus, EmailAddress, MailError, MailboxKind, OutboxState, SendRequest,
};
use open_workspace_mail_smtp_out::{
    base_retry_delay_ms, filter_ssrf_ips, is_forbidden_ssrf_ip, normalize_mx_records, DkimSigner,
    MxLookupOutcome, OutboxWorker, OutboxWorkerConfig, SmtpRelayConfig, OUTBOX_MAX_TTL_MS,
};
use open_workspace_mail_store::{
    DbPool, DkimAlg, DkimKeySealer, EnqueueOutboundRequest, LocalBlobStore, MailStore,
};
use rcgen::{generate_simple_self_signed, CertifiedKey};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::ServerConfig;
use std::borrow::Borrow;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::hash::Hash;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio_rustls::TlsAcceptor;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Test DB / Event Sink / DNS Cache Helpers
// ---------------------------------------------------------------------------

fn core_tables_ddl(big: &str) -> String {
    format!(
        r#"
        CREATE TABLE schema_migrations (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at {big} NOT NULL
        );
        CREATE TABLE workspaces (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            join_policy TEXT NOT NULL DEFAULT 'invitation',
            created_at {big} NOT NULL,
            created_by TEXT NOT NULL
        );
        CREATE TABLE mail_blobs (
            blob_key TEXT PRIMARY KEY,
            sha256 TEXT NOT NULL,
            compression TEXT NOT NULL DEFAULT 'zstd',
            raw_size {big} NOT NULL,
            stored_size {big} NOT NULL,
            ref_count INTEGER NOT NULL DEFAULT 1,
            unreferenced_at {big},
            created_at {big} NOT NULL
        );
        CREATE INDEX mail_blobs_gc ON mail_blobs (unreferenced_at) WHERE unreferenced_at IS NOT NULL;

        CREATE TABLE mail_domains (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            domain TEXT NOT NULL,
            verified INTEGER NOT NULL DEFAULT 0,
            dkim_selector TEXT NOT NULL,
            dkim_alg TEXT NOT NULL DEFAULT 'ed25519',
            dkim_public_key TEXT NOT NULL,
            dkim_secret_ref TEXT NOT NULL,
            dkim_next_selector TEXT,
            dkim_next_public_key TEXT,
            dkim_next_secret_ref TEXT,
            outbound_mode TEXT NOT NULL DEFAULT 'direct',
            created_at {big} NOT NULL,
            updated_at {big} NOT NULL,
            UNIQUE (domain)
        );
        CREATE INDEX mail_domains_workspace ON mail_domains (workspace_id);

        CREATE TABLE mail_mailboxes (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            domain_id TEXT NOT NULL REFERENCES mail_domains (id) ON DELETE CASCADE,
            address TEXT NOT NULL,
            kind TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            display_name TEXT NOT NULL DEFAULT '',
            text_signature TEXT NOT NULL DEFAULT '',
            vacation_json TEXT,
            version INTEGER NOT NULL DEFAULT 1,
            modseq {big} NOT NULL DEFAULT 1,
            quota_bytes {big} NOT NULL DEFAULT 10737418240,
            used_bytes {big} NOT NULL DEFAULT 0,
            created_at {big} NOT NULL,
            updated_at {big} NOT NULL
        );
        CREATE UNIQUE INDEX mail_mailboxes_active_addr ON mail_mailboxes (workspace_id, address) WHERE status = 'active';
        CREATE INDEX mail_mailboxes_workspace_addr ON mail_mailboxes (workspace_id, address);

        CREATE TABLE mail_folders (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            role TEXT,
            parent_id TEXT REFERENCES mail_folders (id) ON DELETE SET NULL,
            uid_validity INTEGER NOT NULL,
            next_uid INTEGER NOT NULL DEFAULT 1,
            total_count INTEGER NOT NULL DEFAULT 0,
            unread_count INTEGER NOT NULL DEFAULT 0,
            created_at {big} NOT NULL,
            UNIQUE (mailbox_id, role),
            UNIQUE (mailbox_id, name)
        );
        CREATE INDEX mail_folders_mailbox ON mail_folders (workspace_id, mailbox_id);

        CREATE TABLE mail_threads (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
            subject_norm TEXT NOT NULL DEFAULT '',
            last_received_at {big} NOT NULL,
            message_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX mail_threads_mailbox_time ON mail_threads (workspace_id, mailbox_id, last_received_at DESC);

        CREATE TABLE mail_messages (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
            thread_id TEXT NOT NULL REFERENCES mail_threads (id) ON DELETE CASCADE,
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
            received_at {big} NOT NULL,
            sent_at {big},
            sent_offset TEXT,
            languages_json TEXT NOT NULL DEFAULT '[]',
            has_attachment INTEGER NOT NULL DEFAULT 0,
            is_seen INTEGER NOT NULL DEFAULT 0,
            is_flagged INTEGER NOT NULL DEFAULT 0,
            is_draft INTEGER NOT NULL DEFAULT 0,
            is_answered INTEGER NOT NULL DEFAULT 0,
            ai_generated INTEGER NOT NULL DEFAULT 0,
            raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
            raw_size {big} NOT NULL,
            modseq {big} NOT NULL,
            created_at {big} NOT NULL
        );
        CREATE UNIQUE INDEX mail_messages_idem ON mail_messages (workspace_id, mailbox_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
        CREATE INDEX mail_messages_mailbox_recv ON mail_messages (workspace_id, mailbox_id, received_at DESC);
        CREATE INDEX mail_messages_thread ON mail_messages (workspace_id, mailbox_id, thread_id, received_at ASC);
        CREATE INDEX mail_messages_rfc_id ON mail_messages (workspace_id, mailbox_id, rfc_message_id);

        CREATE TABLE mail_message_folders (
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
            folder_id TEXT NOT NULL REFERENCES mail_folders (id) ON DELETE CASCADE,
            message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
            imap_uid INTEGER NOT NULL,
            added_at {big} NOT NULL,
            PRIMARY KEY (folder_id, message_id),
            UNIQUE (folder_id, imap_uid)
        );
        CREATE INDEX mail_message_folders_msg ON mail_message_folders (workspace_id, mailbox_id, message_id);

        CREATE TABLE mail_drafts (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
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
            headers_json TEXT NOT NULL DEFAULT '{{}}',
            ai_generated INTEGER NOT NULL DEFAULT 0,
            saved_at {big} NOT NULL
        );
        CREATE INDEX mail_drafts_mailbox ON mail_drafts (workspace_id, mailbox_id, saved_at DESC);

        CREATE TABLE mail_attachments (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
            message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
            part_id TEXT NOT NULL,
            filename TEXT NOT NULL,
            content_type TEXT NOT NULL,
            size {big} NOT NULL,
            cid TEXT,
            is_inline INTEGER NOT NULL DEFAULT 0,
            blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key)
        );
        CREATE INDEX mail_attachments_message ON mail_attachments (workspace_id, message_id);

        CREATE TABLE mail_outbox_queue (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            send_id TEXT,
            mailbox_id TEXT REFERENCES mail_mailboxes (id) ON DELETE SET NULL,
            rfc_message_id TEXT NOT NULL,
            env_id TEXT NOT NULL,
            mail_from TEXT NOT NULL,
            rcpt_to TEXT NOT NULL,
            rcpt_domain TEXT NOT NULL,
            raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
            state TEXT NOT NULL DEFAULT 'queued',
            attempt_count INTEGER NOT NULL DEFAULT 0,
            next_retry_at {big} NOT NULL,
            expires_at {big} NOT NULL,
            lease_owner TEXT,
            lease_until {big},
            remote_host TEXT,
            last_smtp_code INTEGER,
            last_smtp_reply TEXT,
            created_at {big} NOT NULL,
            updated_at {big} NOT NULL
        );
        CREATE INDEX mail_outbox_due ON mail_outbox_queue (state, next_retry_at) WHERE state IN ('queued', 'retrying', 'sending');
        CREATE INDEX mail_outbox_env ON mail_outbox_queue (env_id, rcpt_to);
        CREATE INDEX mail_outbox_send ON mail_outbox_queue (workspace_id, send_id);

        CREATE TABLE mail_delivery_events (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            send_id TEXT,
            queue_id TEXT,
            rfc_message_id TEXT NOT NULL,
            recipient TEXT NOT NULL,
            status TEXT NOT NULL,
            smtp_code INTEGER,
            smtp_reply TEXT,
            remote_host TEXT,
            attempt INTEGER NOT NULL DEFAULT 1,
            created_at {big} NOT NULL
        );
        CREATE INDEX mail_delivery_events_send ON mail_delivery_events (workspace_id, send_id, created_at ASC);
        CREATE INDEX mail_delivery_events_retention ON mail_delivery_events (workspace_id, created_at);

        CREATE TABLE mail_app_passwords (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            user_id TEXT NOT NULL,
            name TEXT NOT NULL,
            prefix TEXT NOT NULL,
            secret_hash TEXT NOT NULL,
            created_at {big} NOT NULL,
            last_used_at {big},
            revoked_at {big}
        );
        CREATE INDEX mail_app_passwords_user ON mail_app_passwords (workspace_id, user_id);
        CREATE INDEX mail_app_passwords_prefix ON mail_app_passwords (prefix) WHERE revoked_at IS NULL;
        "#
    )
}

#[derive(Default)]
struct RecordingEventSink {
    arrived: Mutex<Vec<(String, ArrivedEvent)>>,
    modseq: Mutex<Vec<(String, ModseqEvent)>>,
    wakes: Mutex<Vec<QueueWakeEvent>>,
}

#[async_trait]
impl MailEventSink for RecordingEventSink {
    async fn publish_arrived(
        &self,
        workspace_id: &str,
        event: &ArrivedEvent,
    ) -> Result<(), MailError> {
        self.arrived
            .lock()
            .unwrap()
            .push((workspace_id.to_string(), event.clone()));
        Ok(())
    }

    async fn publish_modseq(&self, mailbox_id: &str, event: &ModseqEvent) -> Result<(), MailError> {
        self.modseq
            .lock()
            .unwrap()
            .push((mailbox_id.to_string(), event.clone()));
        Ok(())
    }

    async fn publish_queue_wake(&self, event: &QueueWakeEvent) -> Result<(), MailError> {
        self.wakes.lock().unwrap().push(event.clone());
        Ok(())
    }
}

async fn setup_sqlite_store(events: Arc<dyn MailEventSink>) -> (Arc<MailStore>, tempfile::TempDir) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("mail.db");
    let db = DbPool::connect(db_path.to_str().unwrap()).await.unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(&core_tables_ddl("INTEGER"))
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail-search', 1)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-1', 'Default', 1, 'admin')")
            .execute(pool)
            .await
            .unwrap();
    }
    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let sealer = Arc::new(DkimKeySealer::ephemeral_test());
    let store = Arc::new(MailStore::new(db, blobs, sealer, events));
    (store, dir)
}

fn test_worker(
    store: Arc<MailStore>,
    events: Arc<dyn MailEventSink>,
    peer_addr: Option<SocketAddr>,
    allow_loopback: bool,
    relay: Option<SmtpRelayConfig>,
) -> OutboxWorker {
    OutboxWorker::new(
        store,
        Arc::new(MimeLimits::default()),
        events,
        Arc::new(LocalMxRateLimiter::new()),
        OutboxWorkerConfig {
            worker_id: format!("worker-{}", Uuid::new_v4()),
            poll_interval: Duration::from_millis(50),
            lease_duration: Duration::from_secs(60),
            max_concurrent: 8,
            ehlo_domain: "mx.openworkspace.test".to_string(),
            relay,
            test_peer_addr: peer_addr,
            test_mx_routes: None,
            allow_loopback_in_test: allow_loopback,
            test_mode: false,
            sealer: None,
        },
    )
}

// ---------------------------------------------------------------------------
// Mock Loopback SMTP / STARTTLS / Implicit TLS / AUTH Server
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RecordedSmtpTx {
    mail_from: String,
    rcpt_to: Vec<String>,
    data: Vec<u8>,
    used_tls: bool,
    auth_user: Option<String>,
    auth_secret: Option<String>,
}

#[derive(Debug, Clone)]
enum MockAction {
    Accept,
    RejectRcpt(String),
    RejectData(String),
}

struct MockSmtpServer {
    addr: SocketAddr,
    received: Arc<Mutex<Vec<RecordedSmtpTx>>>,
    actions: Arc<Mutex<VecDeque<MockAction>>>,
    _shutdown: watch::Sender<bool>,
}

impl MockSmtpServer {
    async fn start(
        actions: Vec<MockAction>,
        implicit_tls: bool,
        advertise_starttls: bool,
        expected_auth: Option<(String, String)>,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let received = Arc::new(Mutex::new(Vec::new()));
        let actions_q = Arc::new(Mutex::new(VecDeque::from(actions)));
        let (tx_shut, mut rx_shut) = watch::channel(false);

        let tls_acceptor = if implicit_tls || advertise_starttls {
            let CertifiedKey { cert, key_pair } =
                generate_simple_self_signed(vec!["localhost".to_string(), "127.0.0.1".to_string()])
                    .unwrap();
            let cert_der = CertificateDer::from(cert.der().to_vec());
            let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_pair.serialize_der()));
            let cfg = ServerConfig::builder_with_provider(Arc::new(
                rustls::crypto::aws_lc_rs::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der], key_der)
            .unwrap();
            Some(TlsAcceptor::from(Arc::new(cfg)))
        } else {
            None
        };

        let received_clone = received.clone();
        let actions_clone = actions_q.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = rx_shut.changed() => {
                        if *rx_shut.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let rec = received_clone.clone();
                        let act = actions_clone.clone();
                        let acceptor = tls_acceptor.clone();
                        let auth_cfg = expected_auth.clone();
                        tokio::spawn(async move {
                            if implicit_tls {
                                if let Some(acc) = acceptor {
                                    if let Ok(tls_stream) = acc.accept(stream).await {
                                        handle_smtp_loop(Box::new(tls_stream), true, true, None, auth_cfg, act, rec).await;
                                    }
                                }
                            } else {
                                handle_smtp_loop(Box::new(stream), false, true, acceptor, auth_cfg, act, rec).await;
                            }
                        });
                    }
                }
            }
        });

        Self {
            addr,
            received,
            actions: actions_q,
            _shutdown: tx_shut,
        }
    }

    fn received(&self) -> Vec<RecordedSmtpTx> {
        self.received.lock().unwrap().clone()
    }

    fn push_action(&self, action: MockAction) {
        self.actions.lock().unwrap().push_back(action);
    }
}

trait AsyncStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncStream for T {}

fn handle_smtp_loop(
    stream: Box<dyn AsyncStream>,
    already_tls: bool,
    send_greeting: bool,
    starttls_acceptor: Option<TlsAcceptor>,
    expected_auth: Option<(String, String)>,
    actions: Arc<Mutex<VecDeque<MockAction>>>,
    received: Arc<Mutex<Vec<RecordedSmtpTx>>>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
        let mut reader = BufReader::new(stream);
        if send_greeting
            && reader
                .get_mut()
                .write_all(b"220 mock.mx.test ESMTP MockMTA\r\n")
                .await
                .is_err()
        {
            return;
        }

        let mut mail_from = String::new();
        let mut rcpt_to = Vec::new();
        let mut auth_user: Option<String> = None;
        let mut auth_secret: Option<String> = None;
        let mut authenticated = expected_auth.is_none();

        let mut line = String::new();
        loop {
            line.clear();
            let n = match reader.read_line(&mut line).await {
                Ok(n) => n,
                Err(_) => return,
            };
            if n == 0 {
                return;
            }
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            let upper = trimmed.to_ascii_uppercase();

            if upper.starts_with("EHLO ") || upper.starts_with("HELO ") {
                let mut caps =
                    String::from("250-mock.mx.test\r\n250-DSN\r\n250-8BITMIME\r\n250-SMTPUTF8\r\n");
                if !already_tls && starttls_acceptor.is_some() {
                    caps.push_str("250-STARTTLS\r\n");
                }
                if expected_auth.is_some() {
                    caps.push_str("250-AUTH PLAIN\r\n");
                }
                caps.push_str("250 OK\r\n");
                let _ = reader.get_mut().write_all(caps.as_bytes()).await;
            } else if upper == "STARTTLS" {
                if let Some(acceptor) = starttls_acceptor {
                    let _ = reader
                        .get_mut()
                        .write_all(b"220 2.0.0 Ready to start TLS\r\n")
                        .await;
                    let inner = reader.into_inner();
                    if let Ok(tls_stream) = acceptor.accept(inner).await {
                        handle_smtp_loop(
                            Box::new(tls_stream),
                            true,
                            false,
                            None,
                            expected_auth,
                            actions,
                            received,
                        )
                        .await;
                    }
                    return;
                } else {
                    let _ = reader
                        .get_mut()
                        .write_all(b"502 STARTTLS not supported\r\n")
                        .await;
                }
            } else if upper.starts_with("AUTH PLAIN ") {
                let b64 = trimmed["AUTH PLAIN ".len()..].trim();
                if let Ok(decoded) = BASE64_STANDARD.decode(b64) {
                    let parts: Vec<&[u8]> = decoded.split(|&b| b == 0).collect();
                    if parts.len() >= 3 {
                        let u = String::from_utf8_lossy(parts[1]).to_string();
                        let p = String::from_utf8_lossy(parts[2]).to_string();
                        auth_user = Some(u.clone());
                        auth_secret = Some(p.clone());
                        if let Some((ref exp_u, ref exp_p)) = expected_auth {
                            if &u == exp_u && &p == exp_p {
                                authenticated = true;
                                let _ = reader
                                    .get_mut()
                                    .write_all(b"235 2.7.0 Authentication successful\r\n")
                                    .await;
                                continue;
                            }
                        }
                    }
                }
                let _ = reader
                    .get_mut()
                    .write_all(b"535 5.7.8 Authentication failed\r\n")
                    .await;
            } else if upper.starts_with("MAIL FROM:") {
                if !authenticated {
                    let _ = reader
                        .get_mut()
                        .write_all(b"530 5.7.0 Authentication required\r\n")
                        .await;
                    continue;
                }
                mail_from = trimmed["MAIL FROM:".len()..].trim().to_string();
                let _ = reader.get_mut().write_all(b"250 2.1.0 Ok\r\n").await;
            } else if upper.starts_with("RCPT TO:") {
                rcpt_to.push(trimmed["RCPT TO:".len()..].trim().to_string());
                let next_act = actions.lock().unwrap().front().cloned();
                if let Some(MockAction::RejectRcpt(reply)) = next_act {
                    actions.lock().unwrap().pop_front();
                    let _ = reader
                        .get_mut()
                        .write_all(format!("{reply}\r\n").as_bytes())
                        .await;
                } else {
                    let _ = reader.get_mut().write_all(b"250 2.1.5 Ok\r\n").await;
                }
            } else if upper == "DATA" {
                let _ = reader
                    .get_mut()
                    .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                    .await;
                let mut body = Vec::new();
                loop {
                    line.clear();
                    let br = match reader.read_line(&mut line).await {
                        Ok(n) => n,
                        Err(_) => return,
                    };
                    if br == 0 {
                        return;
                    }
                    if line == ".\r\n" || line == ".\n" {
                        break;
                    }
                    if let Some(stripped) = line.strip_prefix("..") {
                        body.push(b'.');
                        body.extend_from_slice(stripped.as_bytes());
                    } else {
                        body.extend_from_slice(line.as_bytes());
                    }
                }
                let next_act = actions
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or(MockAction::Accept);
                match next_act {
                    MockAction::Accept => {
                        received.lock().unwrap().push(RecordedSmtpTx {
                            mail_from: mail_from.clone(),
                            rcpt_to: rcpt_to.clone(),
                            data: body,
                            used_tls: already_tls,
                            auth_user: auth_user.clone(),
                            auth_secret: auth_secret.clone(),
                        });
                        let _ = reader
                            .get_mut()
                            .write_all(b"250 2.0.0 Ok: queued as mock-queue-1\r\n")
                            .await;
                    }
                    MockAction::RejectData(reply) | MockAction::RejectRcpt(reply) => {
                        let _ = reader
                            .get_mut()
                            .write_all(format!("{reply}\r\n").as_bytes())
                            .await;
                    }
                }
            } else if upper == "RSET" {
                mail_from.clear();
                rcpt_to.clear();
                let _ = reader.get_mut().write_all(b"250 2.0.0 Ok\r\n").await;
            } else if upper == "QUIT" {
                let _ = reader.get_mut().write_all(b"221 2.0.0 Bye\r\n").await;
                return;
            } else {
                let _ = reader.get_mut().write_all(b"250 Ok\r\n").await;
            }
        }
    })
}

// ---------------------------------------------------------------------------
// Offline mail-auth DKIM verification cache helper
// ---------------------------------------------------------------------------

struct MapCache<K, V>(Mutex<HashMap<K, (V, Instant)>>);

impl<K, V> MapCache<K, V> {
    fn new() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
}

impl<K: Hash + Eq, V: Clone> ResolverCache<K, V> for MapCache<K, V> {
    fn get<Q>(&self, name: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let map = self.0.lock().unwrap();
        let (value, expires) = map.get(name)?;
        (*expires > Instant::now()).then(|| value.clone())
    }

    fn remove<Q>(&self, name: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.0.lock().unwrap().remove(name).map(|(value, _)| value)
    }

    fn insert(&self, key: K, value: V, valid_until: Instant) {
        self.0.lock().unwrap().insert(key, (value, valid_until));
    }
}

type Answer<T> = Result<RecordSet<T>, Negative>;

struct TestDnsCaches {
    txt: MapCache<Box<str>, TxtRecord>,
    mx: MapCache<Box<str>, Answer<Mx>>,
    ipv4: MapCache<Box<str>, Answer<Ipv4Addr>>,
    ipv6: MapCache<Box<str>, Answer<Ipv6Addr>>,
    ptr: MapCache<IpAddr, Answer<Box<str>>>,
}

impl TestDnsCaches {
    fn new() -> Self {
        Self {
            txt: MapCache::new(),
            mx: MapCache::new(),
            ipv4: MapCache::new(),
            ipv6: MapCache::new(),
            ptr: MapCache::new(),
        }
    }

    fn add_dkim_txt(&self, dns_name: &str, dns_value: &str) {
        let fqdn = if dns_name.ends_with('.') {
            dns_name.to_ascii_lowercase()
        } else {
            format!("{}.", dns_name.to_ascii_lowercase())
        };
        let key = DomainKey::parse(dns_value.as_bytes()).unwrap();
        self.txt.insert(
            fqdn.into_boxed_str(),
            TxtRecord::from(key),
            Instant::now() + Duration::from_secs(3600),
        );
    }
}

impl DnsCache for TestDnsCaches {
    type Txt = MapCache<Box<str>, TxtRecord>;
    type Mx = MapCache<Box<str>, Answer<Mx>>;
    type Ipv4 = MapCache<Box<str>, Answer<Ipv4Addr>>;
    type Ipv6 = MapCache<Box<str>, Answer<Ipv6Addr>>;
    type Ptr = MapCache<IpAddr, Answer<Box<str>>>;

    fn txt(&self) -> Option<&Self::Txt> {
        Some(&self.txt)
    }
    fn mx(&self) -> Option<&Self::Mx> {
        Some(&self.mx)
    }
    fn ipv4(&self) -> Option<&Self::Ipv4> {
        Some(&self.ipv4)
    }
    fn ipv6(&self) -> Option<&Self::Ipv6> {
        Some(&self.ipv6)
    }
    fn ptr(&self) -> Option<&Self::Ptr> {
        Some(&self.ptr)
    }
}

// ---------------------------------------------------------------------------
// Integration & Unit Tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn same_deployment_local_delivery_and_alias_with_events_and_no_smtp_hop() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();

    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();
    let bob = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "bob@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Bob".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();
    store
        .set_alias("ws-1", &bob.id, "sales@example.test", true)
        .await
        .unwrap();

    // Point test_peer_addr at an unstarted port to prove NO external SMTP hop occurs for local domain.
    let worker = test_worker(
        store.clone(),
        events.clone(),
        Some("127.0.0.1:9".parse().unwrap()),
        true,
        None,
    );

    let outcome = worker
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-local-1".to_string(),
                message_id: "msg-local-1@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["sales@example.test".to_string()],
                cc: vec![],
                bcc: vec!["secret@example.test".to_string()],
                subject: "Hello local".to_string(),
                text: "Fast local path".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();

    assert_eq!(outcome.state, "partial");
    assert_eq!(outcome.recipients.len(), 2);
    assert_eq!(outcome.recipients[0].address, "sales@example.test");
    assert_eq!(
        outcome.recipients[0].status,
        Some(DeliveryStatus::Delivered)
    );
    assert_eq!(outcome.recipients[1].address, "secret@example.test");
    assert_eq!(outcome.recipients[1].state, "refused");
    assert_eq!(outcome.recipients[1].status, Some(DeliveryStatus::Bounced));

    let bob_inbox = store
        .list_messages("ws-1", &bob.id, Some("inbox"), None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(bob_inbox.total, 1);
    let bob_detail = store
        .get_message("ws-1", &bob.id, &bob_inbox.messages[0].id)
        .await
        .unwrap()
        .unwrap();
    assert!(
        bob_detail.bcc.is_empty(),
        "Bcc must be redacted on delivered copy"
    );

    let alice_sent = store
        .list_messages("ws-1", &alice.id, Some("sent"), None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(alice_sent.total, 1);
    let alice_sent_detail = store
        .get_message("ws-1", &alice.id, &alice_sent.messages[0].id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(alice_sent_detail.bcc.len(), 1, "Sent copy preserves Bcc");

    {
        let arrived = events.arrived.lock().unwrap();
        assert!(arrived.iter().any(|(_, ev)| ev.mailbox_id == bob.id));
        let modseqs = events.modseq.lock().unwrap();
        assert!(modseqs.iter().any(|(mbx_id, _)| mbx_id == &bob.id));
    }

    // Also test OwnSendRequest local delivery without Sent copy.
    let own_out = worker
        .submit_own(&OwnSendRequest {
            send_id: "own-local-1".to_string(),
            workspace_id: "ws-1".to_string(),
            from: EmailAddress {
                email: "noreply@example.test".to_string(),
                name: Some("System".to_string()),
            },
            to: "bob@example.test".to_string(),
            subject: "System alert".to_string(),
            text: "Notice".to_string(),
            html: None,
            language: Some("en".to_string()),
            auto_submitted: Some("auto-generated".to_string()),
            calendar: None,
            headers: HashMap::new(),
            relay: None,
        })
        .await
        .unwrap();
    assert_eq!(own_out.state, "submitted");
    assert_eq!(
        own_out.recipients[0].status,
        Some(DeliveryStatus::Delivered)
    );

    // Idempotent retry on submit_send returns found = Some(true) and does not duplicate.
    let retry_out = worker
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-local-1".to_string(),
                message_id: "msg-local-1@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["sales@example.test".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Hello local".to_string(),
                text: "Fast local path".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: true,
            },
        )
        .await
        .unwrap();
    assert_eq!(retry_out.found, Some(true));
    assert_eq!(
        store
            .list_messages("ws-1", &bob.id, Some("inbox"), None, None, 20, 0)
            .await
            .unwrap()
            .total,
        2
    );
}

#[tokio::test]
async fn submit_raw_submission_redacts_bcc_and_enforces_mime_limits() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let server = MockSmtpServer::start(vec![MockAction::Accept], false, false, None).await;
    let worker = test_worker(store.clone(), events, Some(server.addr), true, None);

    let raw = concat!(
        "From: alice@example.test\r\n",
        "To: bob@remote.org\r\n",
        "Bcc: hidden@remote.org,\r\n",
        "  second-hidden@remote.org\r\n",
        "Subject: Raw submission\r\n",
        "Message-ID: <raw-sub-1@example.test>\r\n",
        "\r\n",
        "Body text\r\n"
    );

    let outcome = worker
        .submit_raw_submission(
            "ws-1",
            &alice.id,
            "alice@example.test",
            &["bob@remote.org".to_string()],
            raw.as_bytes(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(outcome.state, "submitted");
    assert_eq!(worker.process_once().await.unwrap(), 1);

    let txs = server.received();
    assert_eq!(txs.len(), 1);
    assert_eq!(txs[0].rcpt_to, vec!["<bob@remote.org>".to_string()]);
    let wire_str = String::from_utf8_lossy(&txs[0].data);
    assert!(
        !wire_str.to_ascii_lowercase().contains("bcc:"),
        "Bcc leaked on SMTP wire: {wire_str}"
    );
    assert!(wire_str.contains("DKIM-Signature:"));
}

#[tokio::test]
async fn lease_preemption_and_expiry_reclaim_prevents_duplicate_sends() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let server = MockSmtpServer::start(vec![MockAction::Accept], false, false, None).await;
    let worker_a = test_worker(store.clone(), events.clone(), Some(server.addr), true, None);
    let worker_b = test_worker(store.clone(), events, Some(server.addr), true, None);

    let raw = b"From: alice@example.test\r\nTo: ext@remote.org\r\nSubject: Lease\r\nMessage-ID: <lease-1@example.test>\r\n\r\nHi\r\n";
    let blob = store.store_blob("message/rfc822", raw).await.unwrap();
    let t0 = 100_000i64;
    let enqueued = store
        .enqueue_outbound(&EnqueueOutboundRequest {
            workspace_id: "ws-1".to_string(),
            send_id: Some("send-lease-1".to_string()),
            mailbox_id: Some(alice.id.clone()),
            rfc_message_id: "lease-1@example.test".to_string(),
            env_id: "env-lease-1".to_string(),
            mail_from: "alice@example.test".to_string(),
            recipients: vec!["ext@remote.org".to_string()],
            raw_blob_key: blob.blob_key,
            next_retry_at: t0,
            expires_at: t0 + OUTBOX_MAX_TTL_MS,
        })
        .await
        .unwrap();
    assert_eq!(enqueued.len(), 1);

    // Worker A claims lease at t0 + 1000 (simulates crash before completion).
    let claimed_a = store
        .claim_outbox_batch("crashed-worker-a", t0 + 1_000, 60_000, 10)
        .await
        .unwrap();
    assert_eq!(claimed_a.len(), 1);
    assert_eq!(claimed_a[0].state, OutboxState::Sending);

    // Worker B runs while lease is active -> 0 items claimed, 0 sends.
    assert_eq!(worker_b.process_once_at(t0 + 20_000).await.unwrap(), 0);
    assert!(server.received().is_empty());

    // Lease expires at t0 + 61_000 -> Worker B reclaims at t0 + 70_000 and delivers exactly once!
    assert_eq!(worker_b.process_once_at(t0 + 70_000).await.unwrap(), 1);
    // Worker A recovering later cannot send again.
    assert_eq!(worker_a.process_once_at(t0 + 71_000).await.unwrap(), 0);

    assert_eq!(server.received().len(), 1);
}

#[tokio::test]
async fn transient_451_retry_backoff_and_250_recovery() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let server = MockSmtpServer::start(
        vec![
            MockAction::RejectRcpt("451 4.7.1 Try again later".to_string()),
            MockAction::Accept,
        ],
        false,
        false,
        None,
    )
    .await;
    let worker = test_worker(store.clone(), events, Some(server.addr), true, None);

    let outcome = worker
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-451-1".to_string(),
                message_id: "msg-451@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["bob@remote.org".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Retry test".to_string(),
                text: "Testing 451".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(outcome.recipients[0].status, Some(DeliveryStatus::Queued));

    let entry = store
        .find_outbox_by_env_and_rcpt(outcome.env_id.as_deref().unwrap(), "bob@remote.org")
        .await
        .unwrap()
        .unwrap();
    let t0 = entry.next_retry_at;

    // First attempt hits 451 -> rescheduled to Retrying with ~60s backoff.
    assert_eq!(worker.process_once_at(t0).await.unwrap(), 1);
    let after_451 = store
        .find_outbox_by_env_and_rcpt(outcome.env_id.as_deref().unwrap(), "bob@remote.org")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_451.state, OutboxState::Retrying);
    assert_eq!(after_451.attempt_count, 1);
    assert_eq!(after_451.last_smtp_code, Some(451));
    let delta = after_451.next_retry_at - t0;
    let base = base_retry_delay_ms(1);
    assert!(
        delta >= (base as f64 * 0.84) as i64 && delta <= (base as f64 * 1.16) as i64,
        "unexpected retry delta: {delta}"
    );

    // Before backoff elapses, nothing claimed.
    assert_eq!(worker.process_once_at(t0 + 10_000).await.unwrap(), 0);

    // After backoff elapses -> second attempt succeeds with 250.
    assert_eq!(
        worker
            .process_once_at(after_451.next_retry_at + 100)
            .await
            .unwrap(),
        1
    );
    let after_250 = store
        .find_outbox_by_env_and_rcpt(outcome.env_id.as_deref().unwrap(), "bob@remote.org")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_250.state, OutboxState::Accepted);
    assert_eq!(after_250.last_smtp_code, Some(250));
    assert_eq!(server.received().len(), 1);
}

#[tokio::test]
async fn permanent_550_bounce_generates_rfc3464_dsn_and_blocks_loops() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let server = MockSmtpServer::start(
        vec![MockAction::RejectRcpt("550 5.1.1 No such user".to_string())],
        false,
        false,
        None,
    )
    .await;
    let worker = test_worker(store.clone(), events, Some(server.addr), true, None);

    let outcome = worker
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "550e8400-e29b-41d4-a716-446655440001".to_string(),
                message_id: "msg-550@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["nobody@remote.org".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Bounce test".to_string(),
                text: "Hi".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();
    let env_id = outcome.env_id.clone().unwrap();

    assert_eq!(worker.process_once().await.unwrap(), 1);

    let entry = store
        .find_outbox_by_env_and_rcpt(&env_id, "nobody@remote.org")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(entry.state, OutboxState::Bounced);
    assert_eq!(entry.last_smtp_code, Some(550));

    // Verify RFC 3464 bounce DSN arrived in Alice's Inbox.
    let inbox = store
        .list_messages("ws-1", &alice.id, Some("inbox"), None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(inbox.total, 1);
    let raw_dsn = store
        .get_raw_message("ws-1", &alice.id, &inbox.messages[0].id)
        .await
        .unwrap()
        .unwrap();
    let parsed_msg = parse_rfc5322(&raw_dsn, &MimeLimits::default()).unwrap();
    assert_eq!(parsed_msg.auto_submitted.as_deref(), Some("auto-replied"));
    let parsed_dsn = parse_dsn(&raw_dsn).unwrap().unwrap();
    assert_eq!(
        parsed_dsn.original_envelope_id.as_deref(),
        Some(env_id.as_str())
    );
    assert_eq!(
        parsed_dsn.recipients[0].final_recipient,
        "nobody@remote.org"
    );
    assert_eq!(parsed_dsn.recipients[0].action, "failed");
    assert_eq!(parsed_dsn.recipients[0].status, "5.1.1");

    // Loop prevention: Auto-Submitted: auto-generated must NOT produce another bounce DSN.
    server.push_action(MockAction::RejectRcpt("550 5.1.1 No such user".to_string()));
    let auto_out = worker
        .submit_own(&OwnSendRequest {
            send_id: "own-auto-550".to_string(),
            workspace_id: "ws-1".to_string(),
            from: EmailAddress {
                email: "alice@example.test".to_string(),
                name: None,
            },
            to: "nobody2@remote.org".to_string(),
            subject: "Auto notice".to_string(),
            text: "Do not bounce".to_string(),
            html: None,
            language: None,
            auto_submitted: Some("auto-generated".to_string()),
            calendar: None,
            headers: HashMap::new(),
            relay: None,
        })
        .await
        .unwrap();
    let _ = auto_out;
    assert_eq!(worker.process_once().await.unwrap(), 1);
    let inbox_after = store
        .list_messages("ws-1", &alice.id, Some("inbox"), None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(
        inbox_after.total, 1,
        "Auto-Submitted message must not generate bounce DSN"
    );

    // Verify 554 permanent rejection at DATA also marks Bounced and generates bounce DSN.
    server.push_action(MockAction::RejectData(
        "554 5.7.1 Policy rejection at DATA".to_string(),
    ));
    let data_bounce = worker
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-554-data".to_string(),
                message_id: "msg-554@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["blocked@remote.org".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Data bounce".to_string(),
                text: "Rejected".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(worker.process_once().await.unwrap(), 1);
    let data_entry = store
        .find_outbox_by_env_and_rcpt(data_bounce.env_id.as_deref().unwrap(), "blocked@remote.org")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(data_entry.state, OutboxState::Bounced);
    assert_eq!(data_entry.last_smtp_code, Some(554));
    assert_eq!(
        store
            .list_messages("ws-1", &alice.id, Some("inbox"), None, None, 20, 0)
            .await
            .unwrap()
            .total,
        2
    );
}

#[tokio::test]
async fn twenty_four_hour_delayed_dsn_and_seventy_two_hour_ttl_expiration() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let server = MockSmtpServer::start(
        vec![
            MockAction::RejectRcpt("451 4.4.1 Deferred".to_string()),
            MockAction::RejectRcpt("451 4.4.1 Still deferred".to_string()),
        ],
        false,
        false,
        None,
    )
    .await;
    let worker = test_worker(store.clone(), events, Some(server.addr), true, None);

    let raw = b"From: alice@example.test\r\nTo: bob@remote.org\r\nSubject: Slow\r\nMessage-ID: <slow-1@example.test>\r\n\r\nWait\r\n";
    let blob = store.store_blob("message/rfc822", raw).await.unwrap();
    let now_real = chrono::Utc::now().timestamp_millis();
    let enqueued = store
        .enqueue_outbound(&EnqueueOutboundRequest {
            workspace_id: "ws-1".to_string(),
            send_id: Some("send-ttl-1".to_string()),
            mailbox_id: Some(alice.id.clone()),
            rfc_message_id: "slow-1@example.test".to_string(),
            env_id: "env-slow-1".to_string(),
            mail_from: "alice@example.test".to_string(),
            recipients: vec!["bob@remote.org".to_string()],
            raw_blob_key: blob.blob_key,
            next_retry_at: now_real - 1_000,
            expires_at: now_real + OUTBOX_MAX_TTL_MS,
        })
        .await
        .unwrap();
    let created_at = enqueued[0].created_at;

    // 25 hours later -> 451 triggers ONE Action: delayed warning DSN.
    let at_25h = created_at + 25 * 3600 * 1_000;
    assert_eq!(worker.process_once_at(at_25h).await.unwrap(), 1);

    let inbox_25h = store
        .list_messages("ws-1", &alice.id, Some("inbox"), None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(inbox_25h.total, 1);
    let raw_delay = store
        .get_raw_message("ws-1", &alice.id, &inbox_25h.messages[0].id)
        .await
        .unwrap()
        .unwrap();
    let dsn_delay = parse_dsn(&raw_delay).unwrap().unwrap();
    assert_eq!(dsn_delay.recipients[0].action, "delayed");

    // 35 hours later -> 451 does NOT emit duplicate delay DSN.
    let entry_mid = store
        .find_outbox_by_env_and_rcpt("env-slow-1", "bob@remote.org")
        .await
        .unwrap()
        .unwrap();
    let at_35h = entry_mid.next_retry_at.max(created_at + 35 * 3600 * 1_000);
    assert_eq!(worker.process_once_at(at_35h).await.unwrap(), 1);
    assert_eq!(
        store
            .list_messages("ws-1", &alice.id, Some("inbox"), None, None, 20, 0)
            .await
            .unwrap()
            .total,
        1
    );

    // Past 72h TTL -> marked Expired and permanent failure DSN delivered.
    let at_73h = created_at + OUTBOX_MAX_TTL_MS + 3600 * 1_000;
    assert_eq!(worker.process_once_at(at_73h).await.unwrap(), 1);

    let expired_entry = store
        .find_outbox_by_env_and_rcpt("env-slow-1", "bob@remote.org")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(expired_entry.state, OutboxState::Expired);

    let inbox_73h = store
        .list_messages("ws-1", &alice.id, Some("inbox"), None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(inbox_73h.total, 2);
    let raw_exp = store
        .get_raw_message("ws-1", &alice.id, &inbox_73h.messages[0].id)
        .await
        .unwrap()
        .unwrap();
    let dsn_exp = parse_dsn(&raw_exp).unwrap().unwrap();
    assert_eq!(dsn_exp.recipients[0].action, "failed");
    assert_eq!(dsn_exp.recipients[0].status, "5.4.7");
}

#[tokio::test]
async fn ssrf_guard_blocks_private_loopback_cgnat_link_local_and_ipv6_ula() {
    let blocked = [
        "127.0.0.1",
        "10.0.0.1",
        "169.254.169.254",
        "172.16.0.1",
        "192.168.1.10",
        "100.64.0.1",
        "100.127.255.254",
        "::1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "::ffff:169.254.169.254",
        "fc00::1",
        "fd12:3456::1",
        "fe80::1",
    ];
    for ip_str in blocked {
        let ip: IpAddr = ip_str.parse().unwrap();
        assert!(is_forbidden_ssrf_ip(ip), "expected SSRF block for {ip_str}");
        assert!(
            filter_ssrf_ips(&[ip], false).is_err(),
            "expected filter_ssrf_ips to reject {ip_str}"
        );
    }

    let allowed = [
        "93.184.216.34",
        "1.1.1.1",
        "2606:2800:220:1:248:1893:25c8:1946",
    ];
    for ip_str in allowed {
        let ip: IpAddr = ip_str.parse().unwrap();
        assert!(
            !is_forbidden_ssrf_ip(ip),
            "unexpected SSRF block for {ip_str}"
        );
        assert_eq!(filter_ssrf_ips(&[ip], false).unwrap(), vec![ip]);
    }

    // Worker with allow_loopback_in_test: false must refuse 127.0.0.1 even if test_peer_addr is set.
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let server = MockSmtpServer::start(vec![MockAction::Accept], false, false, None).await;
    let worker = test_worker(store.clone(), events, Some(server.addr), false, None);

    let outcome = worker
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-ssrf-1".to_string(),
                message_id: "ssrf-1@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["target@remote.org".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "SSRF".to_string(),
                text: "Blocked".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();

    assert_eq!(worker.process_once().await.unwrap(), 1);
    assert!(
        server.received().is_empty(),
        "SSRF must prevent TCP connection"
    );

    let entry = store
        .find_outbox_by_env_and_rcpt(outcome.env_id.as_deref().unwrap(), "target@remote.org")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(entry.state, OutboxState::Bounced);
    assert_eq!(entry.last_smtp_code, Some(550));
}

#[test]
fn null_mx_and_mx_preference_sorting() {
    assert_eq!(
        normalize_mx_records("null.example", &[(0, ".".to_string())]),
        MxLookupOutcome::NullMx
    );

    let sorted = normalize_mx_records(
        "example.org",
        &[
            (20, "mx2.example.org.".to_string()),
            (10, "mx1.example.org.".to_string()),
            (10, "mx0.example.org.".to_string()),
        ],
    );
    match sorted {
        MxLookupOutcome::Targets(targets) => {
            assert_eq!(targets[0].preference, 10);
            assert_eq!(targets[0].exchange, "mx0.example.org");
            assert_eq!(targets[1].exchange, "mx1.example.org");
            assert_eq!(targets[2].preference, 20);
            assert_eq!(targets[2].exchange, "mx2.example.org");
        }
        other => panic!("unexpected MX outcome: {other:?}"),
    }

    // Empty MX falls back to implicit A/AAAA target.
    match normalize_mx_records("fallback.org.", &[]) {
        MxLookupOutcome::Targets(targets) => {
            assert_eq!(targets.len(), 1);
            assert_eq!(targets[0].exchange, "fallback.org");
        }
        other => panic!("unexpected fallback outcome: {other:?}"),
    }
}

#[tokio::test]
async fn dkim_ed25519_rsa2048_signing_verification_and_dual_selector_rotation() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events).await;

    // 1. Ed25519 domain + dual-selector rotation
    let dom_ed = store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "ed.example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();

    let caches = TestDnsCaches::new();
    caches.add_dkim_txt(&dom_ed.dkim_dns_name, &dom_ed.dkim_dns_value);

    let raw_msg = concat!(
        "From: alice@ed.example.test\r\n",
        "To: bob@remote.org\r\n",
        "Subject: DKIM Ed25519 test\r\n",
        "Date: Thu, 3 Dec 2026 09:00:00 +0000\r\n",
        "Message-ID: <dkim-ed@ed.example.test>\r\n",
        "\r\n",
        "Signed body\r\n"
    )
    .as_bytes();

    let signer1 = DkimSigner::load_for_domain(&store, None, "ed.example.test")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(signer1.selector(), "ow1");
    assert_eq!(signer1.alg(), DkimAlg::Ed25519);
    let signed1 = signer1.sign(raw_msg).unwrap();

    let authenticator = MessageAuthenticator::new_system_conf().unwrap();
    let parsed1 = AuthenticatedMessage::parse(&signed1).unwrap();
    let res1 = authenticator
        .verify_dkim(Parameters::new(&parsed1).with_cache(&caches))
        .await;
    assert_eq!(res1.len(), 1);
    assert_eq!(res1[0].result(), &DkimResult::Pass);

    // Stage ow2
    let rot = store
        .rotate_dkim(
            "ws-1",
            "ed.example.test",
            &DkimRotateRequest {
                promote: Some(false),
                selector: Some("ow2".to_string()),
                alg: None,
            },
        )
        .await
        .unwrap();
    caches.add_dkim_txt(
        rot.dkim_next_dns_name.as_deref().unwrap(),
        rot.dkim_next_dns_value.as_deref().unwrap(),
    );
    let all_staged = DkimSigner::load_all_for_domain(&store, None, "ed.example.test")
        .await
        .unwrap();
    assert_eq!(all_staged.len(), 2);

    // Promote ow2 -> active signer must switch to ow2 and pass verification!
    store
        .rotate_dkim(
            "ws-1",
            "ed.example.test",
            &DkimRotateRequest {
                promote: Some(true),
                selector: None,
                alg: None,
            },
        )
        .await
        .unwrap();
    let signer2 = DkimSigner::load_for_domain(&store, None, "ed.example.test")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(signer2.selector(), "ow2");
    let signed2 = signer2.sign(raw_msg).unwrap();
    let parsed2 = AuthenticatedMessage::parse(&signed2).unwrap();
    let res2 = authenticator
        .verify_dkim(Parameters::new(&parsed2).with_cache(&caches))
        .await;
    assert_eq!(res2.len(), 1);
    assert_eq!(res2[0].result(), &DkimResult::Pass);

    // 2. RSA-2048 domain signing & verification
    let dom_rsa = store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "rsa.example.test".to_string(),
            dkim_selector: Some("r1".to_string()),
            dkim_alg: Some("rsa2048".to_string()),
        })
        .await
        .unwrap();
    caches.add_dkim_txt(&dom_rsa.dkim_dns_name, &dom_rsa.dkim_dns_value);

    let signer_rsa = DkimSigner::load_for_domain(&store, None, "rsa.example.test")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(signer_rsa.alg(), DkimAlg::Rsa2048);

    let raw_rsa = concat!(
        "From: alice@rsa.example.test\r\n",
        "To: bob@remote.org\r\n",
        "Subject: DKIM RSA test\r\n",
        "Date: Thu, 3 Dec 2026 09:00:00 +0000\r\n",
        "Message-ID: <dkim-rsa@rsa.example.test>\r\n",
        "\r\n",
        "Signed RSA body\r\n"
    )
    .as_bytes();
    let signed_rsa = signer_rsa.sign(raw_rsa).unwrap();
    let parsed_rsa = AuthenticatedMessage::parse(&signed_rsa).unwrap();
    let res_rsa = authenticator
        .verify_dkim(Parameters::new(&parsed_rsa).with_cache(&caches))
        .await;
    assert_eq!(res_rsa.len(), 1);
    assert_eq!(res_rsa[0].result(), &DkimResult::Pass);
}

#[tokio::test]
async fn smart_host_relay_starttls_and_implicit_tls_with_auth_and_redacted_debug() {
    let relay_cfg = SmtpRelayConfig {
        host: "127.0.0.1".to_string(),
        port: 587,
        security: "starttls".to_string(),
        user: Some("relay-user".to_string()),
        secret: Some("super-secret-relay-password".to_string()),
    };
    let debug_str = format!("{relay_cfg:?}");
    assert!(!debug_str.contains("super-secret-relay-password"));
    assert!(debug_str.contains("[REDACTED]"));

    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();

    // 1. STARTTLS + AUTH PLAIN relay
    let starttls_relay = MockSmtpServer::start(
        vec![MockAction::Accept],
        false,
        true,
        Some(("relay-user".to_string(), "relay-secret".to_string())),
    )
    .await;

    let worker = test_worker(store.clone(), events.clone(), None, true, None);
    let out1 = worker
        .submit_own(&OwnSendRequest {
            send_id: "550e8400-e29b-41d4-a716-446655440099".to_string(),
            workspace_id: "ws-1".to_string(),
            from: EmailAddress {
                email: "noreply@example.test".to_string(),
                name: None,
            },
            to: "dest@remote.org".to_string(),
            subject: "Relay STARTTLS".to_string(),
            text: "Via relay".to_string(),
            html: None,
            language: None,
            auto_submitted: None,
            calendar: None,
            headers: HashMap::new(),
            relay: Some(OutboundRelayOverride {
                host: "127.0.0.1".to_string(),
                port: starttls_relay.addr.port(),
                security: "starttls".to_string(),
                user: Some("relay-user".to_string()),
                secret: Some("relay-secret".to_string()),
            }),
        })
        .await
        .unwrap();
    assert_eq!(out1.state, "submitted");
    assert_eq!(worker.process_once().await.unwrap(), 1);

    let txs1 = starttls_relay.received();
    assert_eq!(txs1.len(), 1);
    assert!(txs1[0].used_tls);
    assert_eq!(txs1[0].auth_user.as_deref(), Some("relay-user"));
    assert_eq!(txs1[0].auth_secret.as_deref(), Some("relay-secret"));
    assert!(txs1[0]
        .mail_from
        .contains("ENVID=550e8400-e29b-41d4-a716-446655440099"));

    // 2. Implicit TLS + AUTH PLAIN configured globally on OutboxWorkerConfig
    let implicit_relay = MockSmtpServer::start(
        vec![MockAction::Accept],
        true,
        false,
        Some(("tls-user".to_string(), "tls-secret".to_string())),
    )
    .await;
    let worker2 = test_worker(
        store.clone(),
        events,
        None,
        true,
        Some(SmtpRelayConfig {
            host: "127.0.0.1".to_string(),
            port: implicit_relay.addr.port(),
            security: "tls".to_string(),
            user: Some("tls-user".to_string()),
            secret: Some("tls-secret".to_string()),
        }),
    );
    worker2
        .submit_own(&OwnSendRequest {
            send_id: "own-tls-relay".to_string(),
            workspace_id: "ws-1".to_string(),
            from: EmailAddress {
                email: "noreply@example.test".to_string(),
                name: None,
            },
            to: "dest2@remote.org".to_string(),
            subject: "Relay Implicit TLS".to_string(),
            text: "Via 465".to_string(),
            html: None,
            language: None,
            auto_submitted: None,
            calendar: None,
            headers: HashMap::new(),
            relay: None,
        })
        .await
        .unwrap();
    assert_eq!(worker2.process_once().await.unwrap(), 1);
    let txs2 = implicit_relay.received();
    assert_eq!(txs2.len(), 1);
    assert!(txs2[0].used_tls);
    assert_eq!(txs2[0].auth_user.as_deref(), Some("tls-user"));
}

#[tokio::test]
async fn worker_run_loop_processes_on_wake_and_exits_on_shutdown() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let server = MockSmtpServer::start(vec![MockAction::Accept], false, false, None).await;
    let worker = Arc::new(test_worker(store, events, Some(server.addr), true, None));

    let (tx_shut, rx_shut) = watch::channel(false);
    let (tx_wake, rx_wake) = mpsc::channel(8);
    let handle = tokio::spawn(worker.clone().run(rx_shut, rx_wake));

    worker
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-run-1".to_string(),
                message_id: "run-1@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["bob@remote.org".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Run loop".to_string(),
                text: "Wake me up".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();
    let _ = tx_wake.send(()).await;

    for _ in 0..40 {
        if !server.received().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(server.received().len(), 1);

    let _ = tx_shut.send(true);
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("worker run loop should exit on shutdown")
        .unwrap();
}

#[tokio::test]
async fn postgres_skip_locked_outbox_delivery_if_available() {
    let base_url = std::env::var("WORKSPACE_TEST_DATABASE_URL")
        .unwrap_or_else(|_| "postgres://127.0.0.1:5432/postgres".to_string());
    let admin_pool = match sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(Duration::from_secs(2))
        .connect(&base_url)
        .await
    {
        Ok(p) => p,
        Err(_) => return,
    };

    let temp_db = format!("mail_smtp_out_test_{}", Uuid::new_v4().simple());
    if sqlx::query(&format!("CREATE DATABASE {temp_db}"))
        .execute(&admin_pool)
        .await
        .is_err()
    {
        return;
    }

    let test_url = if let Some((prefix, _)) = base_url.rsplit_once('/') {
        format!("{prefix}/{temp_db}")
    } else {
        format!("{base_url}/{temp_db}")
    };

    let dir = tempdir().unwrap();
    let db = DbPool::connect(&test_url).await.unwrap();
    if let DbPool::Postgres(ref pool) = db {
        sqlx::raw_sql(&core_tables_ddl("BIGINT"))
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail-search', 1)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-1', 'Default', 1, 'admin')")
            .execute(pool)
            .await
            .unwrap();
    }

    let events = Arc::new(RecordingEventSink::default());
    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let sealer = Arc::new(DkimKeySealer::ephemeral_test());
    let store = Arc::new(MailStore::new(db, blobs, sealer, events.clone()));

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let server = MockSmtpServer::start(vec![MockAction::Accept], false, false, None).await;
    let worker_a = Arc::new(test_worker(
        store.clone(),
        events.clone(),
        Some(server.addr),
        true,
        None,
    ));
    let worker_b = Arc::new(test_worker(
        store.clone(),
        events,
        Some(server.addr),
        true,
        None,
    ));

    worker_a
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-pg-1".to_string(),
                message_id: "pg-1@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["bob@remote.org".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "PG SKIP LOCKED".to_string(),
                text: "Testing PG queue".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();

    let (res_a, res_b) = tokio::join!(worker_a.process_once(), worker_b.process_once());
    let total_claimed = res_a.unwrap() + res_b.unwrap();
    assert_eq!(total_claimed, 1, "FOR UPDATE SKIP LOCKED must claim once");
    assert_eq!(server.received().len(), 1);

    drop(worker_a);
    drop(worker_b);
    drop(store);
    let _ = sqlx::query(&format!("DROP DATABASE IF EXISTS {temp_db} WITH (FORCE)"))
        .execute(&admin_pool)
        .await;
}

#[tokio::test]
async fn test_mode_refuses_outside_and_invalid_domains_without_queueing() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "openworkspace.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();

    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@openworkspace.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();
    let bob = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "bob@openworkspace.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Bob".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();

    // 1. test_mode: true with test_peer_addr: None refuses .invalid and other outside domains
    let worker_no_peer = OutboxWorker::new(
        store.clone(),
        Arc::new(MimeLimits::default()),
        events.clone(),
        Arc::new(LocalMxRateLimiter::new()),
        OutboxWorkerConfig {
            test_mode: true,
            ehlo_domain: "mx.openworkspace.test".to_string(),
            ..OutboxWorkerConfig::default()
        },
    );

    let refused = worker_no_peer
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-test-refused-1".to_string(),
                message_id: "test-refused-1@openworkspace.test".to_string(),
                from: "alice@openworkspace.test".to_string(),
                to: vec![
                    "check@outside.invalid".to_string(),
                    "ext@example.com".to_string(),
                ],
                cc: vec![],
                bcc: vec![],
                subject: "Connection test".to_string(),
                text: "Probe".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();

    assert_eq!(refused.state, "refused");
    assert_eq!(refused.recipients.len(), 2);
    for rcpt in &refused.recipients {
        assert_eq!(rcpt.state, "refused");
        assert_eq!(rcpt.status, Some(DeliveryStatus::Bounced));
        assert_eq!(
            rcpt.reply.as_deref(),
            Some("550 5.1.2 Relaying to outside domains disabled in test mode")
        );
    }

    // 2. Mixed local + .invalid returns "partial" and delivers local mailbox without queueing
    let partial = worker_no_peer
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-test-partial-1".to_string(),
                message_id: "test-partial-1@openworkspace.test".to_string(),
                from: "alice@openworkspace.test".to_string(),
                to: vec![
                    "bob@openworkspace.test".to_string(),
                    "check@outside.invalid".to_string(),
                ],
                cc: vec![],
                bcc: vec![],
                subject: "Mixed local and invalid".to_string(),
                text: "Local arrives, invalid refused".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();

    assert_eq!(partial.state, "partial");
    assert_eq!(partial.recipients[0].address, "bob@openworkspace.test");
    assert_eq!(partial.recipients[0].state, "accepted");
    assert_eq!(
        partial.recipients[0].status,
        Some(DeliveryStatus::Delivered)
    );
    assert_eq!(partial.recipients[1].address, "check@outside.invalid");
    assert_eq!(partial.recipients[1].state, "refused");
    assert_eq!(partial.recipients[1].status, Some(DeliveryStatus::Bounced));

    let DbPool::Sqlite(pool) = store.db() else {
        panic!("expected sqlite pool");
    };
    let queued_count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM mail_outbox_queue")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(
        queued_count.0, 0,
        "refused test-mode recipients must not be enqueued"
    );
    let bob_msgs: (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM mail_messages WHERE mailbox_id = $1")
            .bind(&bob.id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(bob_msgs.0, 1);

    // 3. Even with test_peer_addr set, RFC 2606 .invalid domains are still refused while other test domains queue
    let worker_with_peer = OutboxWorker::new(
        store.clone(),
        Arc::new(MimeLimits::default()),
        events.clone(),
        Arc::new(LocalMxRateLimiter::new()),
        OutboxWorkerConfig {
            test_mode: true,
            test_peer_addr: Some("127.0.0.1:2525".parse().unwrap()),
            allow_loopback_in_test: true,
            ehlo_domain: "mx.openworkspace.test".to_string(),
            ..OutboxWorkerConfig::default()
        },
    );

    let invalid_with_peer = worker_with_peer
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-test-invalid-peer".to_string(),
                message_id: "test-invalid-peer@openworkspace.test".to_string(),
                from: "alice@openworkspace.test".to_string(),
                to: vec!["check@outside.invalid".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Invalid domain with peer".to_string(),
                text: "Should still refuse .invalid".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(invalid_with_peer.state, "refused");
    assert_eq!(
        invalid_with_peer.recipients[0].status,
        Some(DeliveryStatus::Bounced)
    );

    let allowed_with_peer = worker_with_peer
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-test-allowed-peer".to_string(),
                message_id: "test-allowed-peer@openworkspace.test".to_string(),
                from: "alice@openworkspace.test".to_string(),
                to: vec!["remote@remote-peer.test".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Allowed external peer test".to_string(),
                text: "Should queue to test_peer_addr".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(allowed_with_peer.state, "submitted");
    assert_eq!(
        allowed_with_peer.recipients[0].status,
        Some(DeliveryStatus::Queued)
    );

    let queued_after: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM mail_outbox_queue")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(queued_after.0, 1);

    // 4. test_mode: true with relay configured (no test_peer_addr) allows non-.invalid external domains
    //    while still refusing .invalid, and allow_loopback_in_test still blocks non-loopback SSRF relay IPs.
    let worker_with_ssrf_relay = OutboxWorker::new(
        store.clone(),
        Arc::new(MimeLimits::default()),
        events,
        Arc::new(LocalMxRateLimiter::new()),
        OutboxWorkerConfig {
            test_mode: true,
            allow_loopback_in_test: true,
            ehlo_domain: "mx.openworkspace.test".to_string(),
            relay: Some(SmtpRelayConfig {
                host: "169.254.169.254".to_string(),
                port: 587,
                security: "none".to_string(),
                user: None,
                secret: None,
            }),
            ..OutboxWorkerConfig::default()
        },
    );

    let invalid_with_relay = worker_with_ssrf_relay
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-test-invalid-relay".to_string(),
                message_id: "test-invalid-relay@openworkspace.test".to_string(),
                from: "alice@openworkspace.test".to_string(),
                to: vec!["check@outside.invalid".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Invalid domain with relay".to_string(),
                text: "Should still refuse .invalid".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(invalid_with_relay.state, "refused");

    let allowed_with_relay = worker_with_ssrf_relay
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-test-allowed-relay".to_string(),
                message_id: "test-allowed-relay@openworkspace.test".to_string(),
                from: "alice@openworkspace.test".to_string(),
                to: vec!["remote@relay-target.test".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Allowed external relay test".to_string(),
                text: "Should queue for relay".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(allowed_with_relay.state, "submitted");
    assert_eq!(
        allowed_with_relay.recipients[0].status,
        Some(DeliveryStatus::Queued)
    );

    // Mark the earlier entry accepted so process_once only picks up the relay entry cleanly.
    sqlx::query(
        "UPDATE mail_outbox_queue SET state = 'accepted' WHERE rcpt_to = 'remote@remote-peer.test'",
    )
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(worker_with_ssrf_relay.process_once().await.unwrap(), 1);
    let relay_entry = store
        .find_outbox_by_env_and_rcpt(
            allowed_with_relay.env_id.as_deref().unwrap(),
            "remote@relay-target.test",
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(relay_entry.state, OutboxState::Bounced);
    assert!(
        relay_entry
            .last_smtp_reply
            .as_deref()
            .unwrap_or_default()
            .contains("SSRF policy"),
        "expected SSRF block reply on non-loopback relay IP even with allow_loopback_in_test=true, got {:?}",
        relay_entry.last_smtp_reply
    );
}

#[tokio::test]
async fn multi_recipient_send_returns_send_id_as_submission_and_tracks_all_recipients() {
    let events = Arc::new(RecordingEventSink::default());
    let (store, _dir) = setup_sqlite_store(events.clone()).await;

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "openworkspace.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();

    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@openworkspace.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();
    let _bob = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "bob@openworkspace.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Bob".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();

    let server = MockSmtpServer::start(
        vec![MockAction::Accept, MockAction::Accept],
        false,
        false,
        None,
    )
    .await;
    let worker = test_worker(store.clone(), events, Some(server.addr), true, None);

    let send_id = "send-multi-rcpt-1";
    let outcome = worker
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: send_id.to_string(),
                message_id: "multi-rcpt-1@openworkspace.test".to_string(),
                from: "alice@openworkspace.test".to_string(),
                to: vec![
                    "bob@openworkspace.test".to_string(),
                    "carol@remote-a.test".to_string(),
                ],
                cc: vec!["dave@remote-b.test".to_string()],
                bcc: vec![],
                subject: "Multi-recipient tracking".to_string(),
                text: "All recipients share send_id".to_string(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();

    assert_eq!(outcome.state, "submitted");
    assert_eq!(outcome.send, send_id);
    assert_eq!(
        outcome.submission.as_deref(),
        Some(send_id),
        "submission must be send_id rather than first queue_id"
    );
    assert_eq!(outcome.recipients.len(), 3);

    let claimed = worker.process_once().await.unwrap();
    assert_eq!(claimed, 2);

    let DbPool::Sqlite(pool) = store.db() else {
        panic!("expected sqlite pool");
    };
    let tracked_rcpts: Vec<(String, String)> = sqlx::query_as(
        "SELECT DISTINCT recipient, status FROM mail_delivery_events WHERE workspace_id = $1 AND send_id = $2 ORDER BY recipient ASC",
    )
    .bind("ws-1")
    .bind(send_id)
    .fetch_all(pool)
    .await
    .unwrap();
    let delivered: Vec<(&str, &str)> = tracked_rcpts
        .iter()
        .filter(|(_, st)| st == "delivered" || st == "accepted")
        .map(|(r, st)| (r.as_str(), st.as_str()))
        .collect();
    assert_eq!(
        delivered,
        vec![
            ("bob@openworkspace.test", "delivered"),
            ("carol@remote-a.test", "accepted"),
            ("dave@remote-b.test", "accepted"),
        ]
    );
}
