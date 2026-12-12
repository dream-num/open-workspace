use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use open_workspace_mail_imap::{
    ImapConfig, ImapServer, MailboxSignal, SubmissionConfig, SubmissionServer, SubmissionSink,
};
use open_workspace_mail_mime::MimeLimits;
use open_workspace_mail_model::api::{
    CreateFolderRequest, CreateMailboxRequest, DomainProvisionRequest, PatchMailboxRequest,
};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
    GatewayRoutePolicy, OutboundRelayPolicy,
};
use open_workspace_mail_model::{
    bus, AuthorizedMailbox, FolderRole, GatewayAuthRequest, GatewayAuthResponse,
    GatewayRouteRequest, GatewayRouteResponse, MailError, MailboxKind, MailboxStatus, SendOutcome,
};
use open_workspace_mail_store::{
    DbPool, DkimKeySealer, IngestMessageInput, LocalBlobStore, MailStore,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};
use tokio_rustls::TlsConnector;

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
        CREATE TABLE mail_threads (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
            subject_norm TEXT NOT NULL DEFAULT '',
            last_received_at {big} NOT NULL,
            message_count INTEGER NOT NULL DEFAULT 0
        );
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
        "#
    )
}

async fn setup_store() -> (Arc<MailStore>, tempfile::TempDir) {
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
    let events = Arc::new(NoopMailEventSink);
    (Arc::new(MailStore::new(db, blobs, sealer, events)), dir)
}

fn build_test_tls() -> (Arc<rustls::ServerConfig>, Arc<rustls::ClientConfig>) {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let cert_der = CertificateDer::from(cert.cert.der().to_vec());
    let key_der = PrivateKeyDer::try_from(cert.key_pair.serialize_der()).unwrap();

    let server_cfg = Arc::new(
        rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der.clone()], key_der)
            .unwrap(),
    );

    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert_der).unwrap();
    let client_cfg = Arc::new(
        rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth(),
    );
    (server_cfg, client_cfg)
}

type MockUsersMap = Arc<Mutex<HashMap<(String, String, String), GatewayAuthEnvelope>>>;

#[derive(Clone, Default)]
struct MockGateway {
    users: MockUsersMap,
}

#[async_trait]
impl GatewayClient for MockGateway {
    async fn route(&self, _req: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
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
        let guard = self.users.lock().unwrap();
        let key = (
            req.username.to_ascii_lowercase(),
            req.credential_type.to_ascii_lowercase(),
            req.secret.clone(),
        );
        if let Some(env) = guard.get(&key) {
            return Ok(env.clone());
        }
        Ok(GatewayAuthEnvelope {
            auth: GatewayAuthResponse {
                ok: false,
                workspace_id: None,
                user_id: None,
                mailboxes: vec![],
                reason: Some("Invalid credentials".to_string()),
            },
            outbound_policy: None,
            security_policy: None,
        })
    }

    async fn events_arrived(&self, _event: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct RecordedSubmission {
    workspace_id: String,
    mailbox_id: String,
    mail_from: String,
    rcpt_to: Vec<String>,
    raw: Vec<u8>,
    relay_override: Option<OutboundRelayPolicy>,
}

#[derive(Default, Clone)]
struct MockSubmissionSink {
    submissions: Arc<Mutex<Vec<RecordedSubmission>>>,
}

#[async_trait]
impl SubmissionSink for MockSubmissionSink {
    async fn submit_raw_submission(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        mail_from: &str,
        rcpt_to: &[String],
        raw: &[u8],
        relay_override: Option<OutboundRelayPolicy>,
    ) -> Result<SendOutcome, MailError> {
        let mut guard = self.submissions.lock().unwrap();
        guard.push(RecordedSubmission {
            workspace_id: workspace_id.to_string(),
            mailbox_id: mailbox_id.to_string(),
            mail_from: mail_from.to_string(),
            rcpt_to: rcpt_to.to_vec(),
            raw: raw.to_vec(),
            relay_override,
        });
        Ok(SendOutcome {
            send: format!("send-{}", guard.len()),
            message_id: "<msg@example.test>".to_string(),
            submission: Some("queued".to_string()),
            state: "queued".to_string(),
            recipients: vec![],
            found: Some(true),
            env_id: Some("env-1".to_string()),
        })
    }
}

struct MailEnv {
    store: Arc<MailStore>,
    _dir: tempfile::TempDir,
    sink: MockSubmissionSink,
    signal_tx: broadcast::Sender<MailboxSignal>,
    tls_client: Arc<rustls::ClientConfig>,
    sub_starttls_addr: SocketAddr,
    sub_tls_addr: SocketAddr,
    imap_tls_addr: SocketAddr,
    imap_starttls_addr: SocketAddr,
    shutdown_tx: watch::Sender<bool>,
    alice_mbx_id: String,
    shared_ro_mbx_id: String,
}

impl MailEnv {
    async fn start() -> Self {
        let (store, dir) = setup_store().await;
        let (tls_server, tls_client) = build_test_tls();
        let (signal_tx, _) = broadcast::channel(64);
        let gateway = MockGateway::default();
        let sink = MockSubmissionSink::default();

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
                display_name: Some("Alice".to_string()),
                quota_bytes: None,
            })
            .await
            .unwrap();
        store
            .create_label_folder(
                "ws-1",
                &alice.id,
                &CreateFolderRequest {
                    name: "Projects".to_string(),
                    role: None,
                    parent_id: None,
                },
            )
            .await
            .unwrap();

        let shared_ro = store
            .create_mailbox(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "support@example.test".to_string(),
                kind: MailboxKind::Shared,
                display_name: Some("Support".to_string()),
                quota_bytes: None,
            })
            .await
            .unwrap();

        let retained = store
            .create_mailbox(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "former@example.test".to_string(),
                kind: MailboxKind::Personal,
                display_name: Some("Former".to_string()),
                quota_bytes: None,
            })
            .await
            .unwrap();
        store
            .patch_mailbox(
                "ws-1",
                &retained.id,
                &PatchMailboxRequest {
                    status: Some(MailboxStatus::Retained),
                    display_name: None,
                    text_signature: None,
                    quota_bytes: None,
                    version: None,
                },
            )
            .await
            .unwrap();

        let auth_env = GatewayAuthEnvelope {
            auth: GatewayAuthResponse {
                ok: true,
                workspace_id: Some("ws-1".to_string()),
                user_id: Some("user-alice".to_string()),
                mailboxes: vec![
                    AuthorizedMailbox {
                        mailbox_id: alice.id.clone(),
                        address: "alice@example.test".to_string(),
                        kind: MailboxKind::Personal,
                        can_read: true,
                        can_send_as: true,
                    },
                    AuthorizedMailbox {
                        mailbox_id: shared_ro.id.clone(),
                        address: "support@example.test".to_string(),
                        kind: MailboxKind::Shared,
                        can_read: true,
                        can_send_as: false,
                    },
                    AuthorizedMailbox {
                        mailbox_id: retained.id.clone(),
                        address: "former@example.test".to_string(),
                        kind: MailboxKind::Shared,
                        can_read: true,
                        can_send_as: true, // Even if can_send_as is true, Retained status forces read-only!
                    },
                ],
                reason: None,
            },
            outbound_policy: Some(OutboundRelayPolicy {
                enabled: true,
                host: "relay.corp.test".to_string(),
                port: 587,
                security: "starttls".to_string(),
                user: Some("relay-user".to_string()),
                secret: Some("relay-secret".to_string()),
            }),
            security_policy: Some(GatewayRoutePolicy {
                spam_filter_enabled: false,
                spam_threshold: None,
                spam_action: None,
                virus_scan_enabled: true,
                block_executable_attachments: true,
                max_inbound_bytes: None,
                max_outbound_attachment_bytes: Some(1024),
                legal_signature: Some("Workspace Legal Notice".to_string()),
                blocked_senders: vec![],
                org_rules: vec![],
            }),
        };

        {
            let mut users = gateway.users.lock().unwrap();
            users.insert(
                (
                    "alice@example.test".to_string(),
                    "password".to_string(),
                    "app-pass-1".to_string(),
                ),
                auth_env.clone(),
            );
            users.insert(
                (
                    "alice@example.test".to_string(),
                    "oauthbearer".to_string(),
                    "oauth-tok-1".to_string(),
                ),
                auth_env,
            );
        }

        let sub_starttls_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sub_starttls_addr = sub_starttls_l.local_addr().unwrap();
        let sub_tls_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sub_tls_addr = sub_tls_l.local_addr().unwrap();

        let imap_tls_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let imap_tls_addr = imap_tls_l.local_addr().unwrap();
        let imap_starttls_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let imap_starttls_addr = imap_starttls_l.local_addr().unwrap();

        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let sub_server = SubmissionServer::new(
            SubmissionConfig {
                starttls_bind: Some(sub_starttls_addr),
                tls_bind: Some(sub_tls_addr),
                tls: tls_server.clone(),
                ehlo_domain: "mail.example.test".to_string(),
                max_message_bytes: 10 * 1024 * 1024,
                reauth_interval: Duration::from_secs(300),
                allow_plain_over_loopback_in_test: false,
            },
            Arc::new(gateway.clone()),
            Arc::new(sink.clone()),
            signal_tx.clone(),
        );
        let sub_sd = shutdown_rx.clone();
        tokio::spawn(async move {
            let _ = sub_server
                .serve_listeners(Some(sub_starttls_l), Some(sub_tls_l), sub_sd)
                .await;
        });

        let imap_server = ImapServer::new(
            ImapConfig {
                tls_bind: Some(imap_tls_addr),
                starttls_bind: Some(imap_starttls_addr),
                tls: tls_server,
                max_idle_connections_per_mailbox: 8,
                max_message_bytes: 10 * 1024 * 1024,
                idle_poll_interval: Duration::from_secs(10),
                reauth_interval: Duration::from_secs(300),
                allow_plain_over_loopback_in_test: false,
            },
            store.clone(),
            Arc::new(gateway.clone()),
            signal_tx.clone(),
        );
        let imap_sd = shutdown_rx.clone();
        tokio::spawn(async move {
            let _ = imap_server
                .serve_listeners(Some(imap_tls_l), Some(imap_starttls_l), imap_sd)
                .await;
        });

        Self {
            store,
            _dir: dir,
            sink,
            signal_tx,
            tls_client,
            sub_starttls_addr,
            sub_tls_addr,
            imap_tls_addr,
            imap_starttls_addr,
            shutdown_tx,
            alice_mbx_id: alice.id,
            shared_ro_mbx_id: shared_ro.id,
        }
    }

    async fn connect_tls(&self, addr: SocketAddr) -> tokio_rustls::client::TlsStream<TcpStream> {
        let tcp = TcpStream::connect(addr).await.unwrap();
        let connector = TlsConnector::from(self.tls_client.clone());
        let domain = ServerName::try_from("localhost").unwrap();
        connector.connect(domain, tcp).await.unwrap()
    }
}

impl Drop for MailEnv {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
    }
}

async fn smtp_read_reply<R: tokio::io::AsyncBufRead + Unpin>(reader: &mut R) -> (String, String) {
    let mut full = String::new();
    let mut code = String::new();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.unwrap();
        assert!(n > 0, "unexpected EOF reading SMTP reply");
        if code.is_empty() && line.len() >= 3 {
            code = line[..3].to_string();
        }
        full.push_str(&line);
        if line.len() >= 4 && line.as_bytes()[3] == b' ' {
            break;
        }
    }
    (code, full)
}

async fn imap_read_until_tag<R: tokio::io::AsyncRead + Unpin>(stream: &mut R, tag: &str) -> String {
    let mut acc = Vec::new();
    let mut buf = [0u8; 4096];
    let ok_prefix = format!("{tag} OK");
    let no_prefix = format!("{tag} NO");
    let bad_prefix = format!("{tag} BAD");

    loop {
        let text = String::from_utf8_lossy(&acc);
        if text.lines().any(|l| {
            l.starts_with(&ok_prefix) || l.starts_with(&no_prefix) || l.starts_with(&bad_prefix)
        }) {
            return text.into_owned();
        }
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf))
            .await
            .expect("IMAP read timeout")
            .unwrap();
        assert!(n > 0, "unexpected EOF waiting for tag {tag}; got: {text}");
        acc.extend_from_slice(&buf[..n]);
    }
}

async fn imap_read_line<R: tokio::io::AsyncRead + Unpin>(stream: &mut R) -> String {
    let mut acc = Vec::new();
    let mut b = [0u8; 1];
    loop {
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut b))
            .await
            .expect("IMAP line timeout")
            .unwrap();
        assert!(n > 0, "unexpected EOF reading IMAP line");
        acc.push(b[0]);
        if acc.ends_with(b"\r\n") {
            return String::from_utf8_lossy(&acc).into_owned();
        }
    }
}

#[tokio::test]
async fn submission_enforces_starttls_anti_spoofing_security_policy_and_implicit_tls() {
    let env = MailEnv::start().await;

    // 1. Pre-TLS AUTH must be refused on :587 STARTTLS port, then succeed after STARTTLS.
    let tcp = TcpStream::connect(env.sub_starttls_addr).await.unwrap();
    let mut reader = BufReader::new(tcp);
    let (code, _) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "220");

    reader
        .get_mut()
        .write_all(b"EHLO client.test\r\n")
        .await
        .unwrap();
    let (code, ehlo_pre) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "250");
    assert!(ehlo_pre.contains("STARTTLS"));
    assert!(!ehlo_pre.contains("AUTH "));

    let plain_b64 = BASE64.encode(b"\0alice@example.test\0app-pass-1");
    reader
        .get_mut()
        .write_all(format!("AUTH PLAIN {plain_b64}\r\n").as_bytes())
        .await
        .unwrap();
    let (code, _) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "530");

    reader.get_mut().write_all(b"STARTTLS\r\n").await.unwrap();
    let (code, _) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "220");

    let tcp = reader.into_inner();
    let connector = TlsConnector::from(env.tls_client.clone());
    let tls = connector
        .connect(ServerName::try_from("localhost").unwrap(), tcp)
        .await
        .unwrap();
    let mut reader = BufReader::new(tls);

    reader
        .get_mut()
        .write_all(b"EHLO client.test\r\n")
        .await
        .unwrap();
    let (code, ehlo_post) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "250");
    assert!(ehlo_post.contains("AUTH PLAIN OAUTHBEARER"));

    reader
        .get_mut()
        .write_all(format!("AUTH PLAIN {plain_b64}\r\n").as_bytes())
        .await
        .unwrap();
    let (code, _) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "235");

    // 2. Spoofing another address or read-only shared mailbox must return 553 5.7.1.
    reader
        .get_mut()
        .write_all(b"MAIL FROM:<eve@example.test>\r\n")
        .await
        .unwrap();
    let (code, reply) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "553");
    assert!(reply.contains("5.7.1"));

    reader
        .get_mut()
        .write_all(b"MAIL FROM:<support@example.test>\r\n")
        .await
        .unwrap();
    let (code, reply) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "553");
    assert!(reply.contains("5.7.1"));

    // 3. Executable attachment blocked by security_policy.
    reader
        .get_mut()
        .write_all(b"MAIL FROM:<alice@example.test>\r\n")
        .await
        .unwrap();
    assert_eq!(smtp_read_reply(&mut reader).await.0, "250");
    reader
        .get_mut()
        .write_all(b"RCPT TO:<bob@remote.org>\r\n")
        .await
        .unwrap();
    assert_eq!(smtp_read_reply(&mut reader).await.0, "250");
    reader.get_mut().write_all(b"DATA\r\n").await.unwrap();
    assert_eq!(smtp_read_reply(&mut reader).await.0, "354");
    let exe_msg = concat!(
        "From: alice@example.test\r\n",
        "To: bob@remote.org\r\n",
        "Subject: Payload\r\n",
        "Content-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n",
        "--b1\r\nContent-Type: text/plain\r\n\r\nHi\r\n",
        "--b1\r\nContent-Type: application/octet-stream; name=\"run.exe\"\r\n",
        "Content-Disposition: attachment; filename=\"run.exe\"\r\n\r\nMZ\r\n",
        "--b1--\r\n",
        ".\r\n"
    );
    reader
        .get_mut()
        .write_all(exe_msg.as_bytes())
        .await
        .unwrap();
    let (code, reply) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "554");
    assert!(reply.contains("Executable"));

    // 4. Valid message gets mandatory legal signature appended and relay_override forwarded.
    reader
        .get_mut()
        .write_all(b"MAIL FROM:<alice@example.test>\r\n")
        .await
        .unwrap();
    assert_eq!(smtp_read_reply(&mut reader).await.0, "250");
    reader
        .get_mut()
        .write_all(b"RCPT TO:<bob@remote.org>\r\n")
        .await
        .unwrap();
    assert_eq!(smtp_read_reply(&mut reader).await.0, "250");
    reader.get_mut().write_all(b"DATA\r\n").await.unwrap();
    assert_eq!(smtp_read_reply(&mut reader).await.0, "354");
    reader
        .get_mut()
        .write_all(
            b"From: alice@example.test\r\nTo: bob@remote.org\r\nSubject: Clean\r\n\r\nHello Bob\r\n.\r\n",
        )
        .await
        .unwrap();
    let (code, _) = smtp_read_reply(&mut reader).await;
    assert_eq!(code, "250");

    reader.get_mut().write_all(b"QUIT\r\n").await.unwrap();
    let _ = smtp_read_reply(&mut reader).await;

    // 5. Implicit TLS (:465) with AUTH OAUTHBEARER.
    let tls_465 = env.connect_tls(env.sub_tls_addr).await;
    let mut r465 = BufReader::new(tls_465);
    assert_eq!(smtp_read_reply(&mut r465).await.0, "220");
    r465.get_mut()
        .write_all(b"EHLO app.test\r\n")
        .await
        .unwrap();
    assert_eq!(smtp_read_reply(&mut r465).await.0, "250");

    let oauth_b64 = BASE64.encode(
        b"n,a=alice@example.test,\x01host=localhost\x01port=465\x01auth=Bearer oauth-tok-1\x01\x01",
    );
    r465.get_mut()
        .write_all(format!("AUTH OAUTHBEARER {oauth_b64}\r\n").as_bytes())
        .await
        .unwrap();
    assert_eq!(smtp_read_reply(&mut r465).await.0, "235");
    r465.get_mut()
        .write_all(b"MAIL FROM:<alice@example.test>\r\n")
        .await
        .unwrap();
    assert_eq!(smtp_read_reply(&mut r465).await.0, "250");
    r465.get_mut()
        .write_all(b"RCPT TO:<carol@remote.org>\r\n")
        .await
        .unwrap();
    assert_eq!(smtp_read_reply(&mut r465).await.0, "250");
    r465.get_mut().write_all(b"DATA\r\n").await.unwrap();
    assert_eq!(smtp_read_reply(&mut r465).await.0, "354");
    r465.get_mut()
        .write_all(
            b"From: alice@example.test\r\nTo: carol@remote.org\r\nSubject: OAuth\r\n\r\nVia 465\r\n.\r\n",
        )
        .await
        .unwrap();
    assert_eq!(smtp_read_reply(&mut r465).await.0, "250");

    let subs = env.sink.submissions.lock().unwrap().clone();
    assert_eq!(subs.len(), 2);
    assert_eq!(subs[0].workspace_id, "ws-1");
    assert_eq!(subs[0].mailbox_id, env.alice_mbx_id);
    assert_eq!(subs[0].mail_from, "alice@example.test");
    assert!(String::from_utf8_lossy(&subs[0].raw).contains("Workspace Legal Notice"));
    assert_eq!(
        subs[0].relay_override.as_ref().unwrap().host,
        "relay.corp.test"
    );
    assert_eq!(subs[1].rcpt_to, vec!["carol@remote.org".to_string()]);

    // 6. AuthRevokedEvent disconnects active authenticated Submission session.
    let _ = env.signal_tx.send(MailboxSignal::AuthRevoked {
        workspace_id: Some("ws-1".to_string()),
        event: bus::AuthRevokedEvent {
            user_id: Some("user-alice".to_string()),
            mailbox_id: None,
            reason: "Revoked".to_string(),
        },
    });
    let (code, _) = smtp_read_reply(&mut r465).await;
    assert_eq!(code, "421");
}

#[tokio::test]
async fn imap_enforces_pre_tls_shared_read_only_fetch_search_condstore_and_idle() {
    let env = MailEnv::start().await;

    // Seed messages in Alice INBOX and Shared Support INBOX.
    let msg1 = concat!(
        "From: Bob <bob@example.test>\r\n",
        "To: Alice <alice@example.test>\r\n",
        "Subject: Quarterly Report\r\n",
        "Message-ID: <q1@example.test>\r\n",
        "Content-Type: multipart/mixed; boundary=\"m1\"\r\n\r\n",
        "--m1\r\n",
        "Content-Type: text/plain; charset=utf-8\r\n\r\n",
        "Hello Alice from report\r\n",
        "--m1\r\n",
        "Content-Type: text/plain; name=\"note.txt\"\r\n",
        "Content-Disposition: attachment; filename=\"note.txt\"\r\n\r\n",
        "Attachment body\r\n",
        "--m1--\r\n"
    );
    env.store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: env.alice_mbx_id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: msg1.as_bytes().to_vec(),
            idempotency_key: None,
            received_at: 1_700_000_000_000,
            is_seen: false,
            is_flagged: false,
            is_draft: false,
            is_answered: false,
            ai_generated: false,
            label_ids: vec![],
            limits: MimeLimits::default(),
        })
        .await
        .unwrap();

    let shared_msg = concat!(
        "From: Customer <cust@remote.org>\r\n",
        "To: Support <support@example.test>\r\n",
        "Subject: Shared Ticket\r\n",
        "Message-ID: <s1@remote.org>\r\n\r\n",
        "Need help\r\n"
    );
    env.store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: env.shared_ro_mbx_id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: shared_msg.as_bytes().to_vec(),
            idempotency_key: None,
            received_at: 1_700_000_001_000,
            is_seen: false,
            is_flagged: false,
            is_draft: false,
            is_answered: false,
            ai_generated: false,
            label_ids: vec![],
            limits: MimeLimits::default(),
        })
        .await
        .unwrap();

    // 1. Pre-TLS LOGIN / AUTHENTICATE must return NO [PRIVACYREQUIRED].
    let mut plain = TcpStream::connect(env.imap_starttls_addr).await.unwrap();
    let greet = imap_read_line(&mut plain).await;
    assert!(greet.contains("STARTTLS"));
    assert!(greet.contains("LOGINDISABLED"));

    plain
        .write_all(b"A1 LOGIN alice@example.test app-pass-1\r\n")
        .await
        .unwrap();
    let res = imap_read_until_tag(&mut plain, "A1").await;
    assert!(res.contains("A1 NO [PRIVACYREQUIRED]"), "got: {res}");

    let ir = BASE64.encode(b"\0alice@example.test\0app-pass-1");
    plain
        .write_all(format!("A2 AUTHENTICATE PLAIN {ir}\r\n").as_bytes())
        .await
        .unwrap();
    let res = imap_read_until_tag(&mut plain, "A2").await;
    assert!(res.contains("A2 NO [PRIVACYREQUIRED]"), "got: {res}");
    drop(plain);

    // 2. Connect over Implicit TLS (:993) with OAUTHBEARER, check NAMESPACE & LIST SPECIAL-USE.
    let mut imap = env.connect_tls(env.imap_tls_addr).await;
    let greet = imap_read_line(&mut imap).await;
    assert!(greet.contains("* OK"));

    let oauth_ir = BASE64.encode(
        b"n,a=alice@example.test,\x01host=localhost\x01port=993\x01auth=Bearer oauth-tok-1\x01\x01",
    );
    imap.write_all(format!("C1 AUTHENTICATE OAUTHBEARER {oauth_ir}\r\n").as_bytes())
        .await
        .unwrap();
    let res = imap_read_until_tag(&mut imap, "C1").await;
    assert!(res.contains("C1 OK"), "got: {res}");

    imap.write_all(b"C2 NAMESPACE\r\n").await.unwrap();
    let ns = imap_read_until_tag(&mut imap, "C2").await;
    assert!(
        ns.contains("* NAMESPACE ((\"\" \"/\")) NIL ((\"Shared/\" \"/\"))"),
        "ns: {ns}"
    );

    imap.write_all(b"C2b ID (\"name\" \"test-client\")\r\n")
        .await
        .unwrap();
    let id_res = imap_read_until_tag(&mut imap, "C2b").await;
    assert!(
        id_res.contains("* ID (\"name\" \"open-workspace-mail\""),
        "id: {id_res}"
    );

    imap.write_all(b"C3 LIST \"\" \"*\"\r\n").await.unwrap();
    let list = imap_read_until_tag(&mut imap, "C3").await;
    assert!(list.contains("\"INBOX\"") || list.contains(" INBOX\r\n"));
    assert!(list.contains("\\Sent"));
    assert!(list.contains("\\Drafts"));
    assert!(list.contains("\\Archive"));
    assert!(list.contains("\\Junk"));
    assert!(list.contains("\\Trash"));
    assert!(list.contains("Projects"));
    assert!(list.contains("Shared/support@example.test/INBOX"));
    assert!(list.contains("Shared/former@example.test/INBOX"));

    imap.write_all(b"C3b LSUB \"\" \"*\"\r\n").await.unwrap();
    let lsub = imap_read_until_tag(&mut imap, "C3b").await;
    assert!(lsub.contains("* LSUB"), "lsub: {lsub}");

    // 3. Strict Read-Only Enforcement on Shared/support@example.test/INBOX and Retained mailbox.
    imap.write_all(b"C4 SELECT \"Shared/support@example.test/INBOX\"\r\n")
        .await
        .unwrap();
    let sel_ro = imap_read_until_tag(&mut imap, "C4").await;
    assert!(sel_ro.contains("C4 OK [READ-ONLY]"), "sel_ro: {sel_ro}");
    assert!(sel_ro.contains("[PERMANENTFLAGS ()]"), "sel_ro: {sel_ro}");

    imap.write_all(b"C5 STORE 1 +FLAGS (\\Seen)\r\n")
        .await
        .unwrap();
    let r = imap_read_until_tag(&mut imap, "C5").await;
    assert!(r.contains("C5 NO [NOPERM]"), "STORE on RO: {r}");

    imap.write_all(b"C6 COPY 1 \"Shared/support@example.test/Archive\"\r\n")
        .await
        .unwrap();
    let r = imap_read_until_tag(&mut imap, "C6").await;
    assert!(r.contains("C6 NO [NOPERM]"), "COPY on RO: {r}");

    imap.write_all(b"C7 MOVE 1 \"Shared/support@example.test/Trash\"\r\n")
        .await
        .unwrap();
    let r = imap_read_until_tag(&mut imap, "C7").await;
    assert!(r.contains("C7 NO [NOPERM]"), "MOVE on RO: {r}");

    imap.write_all(b"C8 EXPUNGE\r\n").await.unwrap();
    let r = imap_read_until_tag(&mut imap, "C8").await;
    assert!(r.contains("C8 NO [NOPERM]"), "EXPUNGE on RO: {r}");

    let append_raw = b"From: x@test\r\nSubject: AppendRO\r\n\r\nhi\r\n";
    imap.write_all(
        format!(
            "C9 APPEND \"Shared/support@example.test/INBOX\" {{{}}}\r\n",
            append_raw.len()
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let cont = imap_read_line(&mut imap).await;
    assert!(
        cont.starts_with('+'),
        "expected + continuation, got: {cont}"
    );
    imap.write_all(append_raw).await.unwrap();
    imap.write_all(b"\r\n").await.unwrap();
    let r = imap_read_until_tag(&mut imap, "C9").await;
    assert!(r.contains("C9 NO [NOPERM]"), "APPEND on RO: {r}");

    // Retained mailbox must also be [READ-ONLY] and reject STORE with [NOPERM].
    imap.write_all(b"C10 SELECT \"Shared/former@example.test/INBOX\"\r\n")
        .await
        .unwrap();
    let sel_ret = imap_read_until_tag(&mut imap, "C10").await;
    assert!(sel_ret.contains("C10 OK [READ-ONLY]"), "sel_ret: {sel_ret}");

    // 4. Personal mailbox: ENABLE CONDSTORE, SELECT INBOX, FETCH (ENVELOPE, BODYSTRUCTURE, partial), SEARCH, STORE, COPY, MOVE, EXPUNGE.
    imap.write_all(b"D1 ENABLE CONDSTORE\r\n").await.unwrap();
    let r = imap_read_until_tag(&mut imap, "D1").await;
    assert!(r.contains("* ENABLED CONDSTORE"));

    imap.write_all(b"D2 SELECT INBOX\r\n").await.unwrap();
    let sel = imap_read_until_tag(&mut imap, "D2").await;
    assert!(sel.contains("* 1 EXISTS"));
    assert!(sel.contains("D2 OK [READ-WRITE]"));
    assert!(sel.contains("[HIGHESTMODSEQ "));

    imap.write_all(
        b"D3 UID FETCH 1 (UID FLAGS RFC822.SIZE ENVELOPE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (Subject)] BODY.PEEK[1]<0.5>)\r\n",
    )
    .await
    .unwrap();
    let fetch = imap_read_until_tag(&mut imap, "D3").await;
    assert!(fetch.contains("ENVELOPE "), "fetch: {fetch}");
    assert!(fetch.contains("Quarterly Report"), "fetch: {fetch}");
    assert!(fetch.contains("BODYSTRUCTURE "), "fetch: {fetch}");
    assert!(
        fetch.contains("BODY[HEADER.FIELDS (Subject)]"),
        "fetch: {fetch}"
    );
    assert!(fetch.contains("BODY[1]<0>"), "fetch: {fetch}");
    assert!(fetch.contains("Hello"), "fetch: {fetch}");

    imap.write_all(b"D4 UID SEARCH SUBJECT \"Quarterly\"\r\n")
        .await
        .unwrap();
    let search = imap_read_until_tag(&mut imap, "D4").await;
    assert!(search.contains("* SEARCH 1"), "search: {search}");

    imap.write_all(b"D5 UID STORE 1 +FLAGS (\\Flagged)\r\n")
        .await
        .unwrap();
    let store_res = imap_read_until_tag(&mut imap, "D5").await;
    assert!(store_res.contains("\\Flagged"), "store: {store_res}");
    assert!(store_res.contains("MODSEQ ("), "store: {store_res}");

    imap.write_all(b"D6 UID COPY 1 Archive\r\n").await.unwrap();
    let copy_res = imap_read_until_tag(&mut imap, "D6").await;
    assert!(copy_res.contains("D6 OK [COPYUID "), "copy: {copy_res}");

    // APPEND a second message to INBOX and then MOVE it to Trash.
    let msg2 = b"From: d@example.test\r\nSubject: Second\r\nMessage-ID: <m2@example.test>\r\n\r\nSecond body\r\n";
    imap.write_all(format!("D7 APPEND INBOX {{{}}}\r\n", msg2.len()).as_bytes())
        .await
        .unwrap();
    let cont2 = imap_read_line(&mut imap).await;
    assert!(cont2.starts_with('+'));
    imap.write_all(msg2).await.unwrap();
    imap.write_all(b"\r\n").await.unwrap();
    let app_res = imap_read_until_tag(&mut imap, "D7").await;
    assert!(app_res.contains("D7 OK [APPENDUID "), "append: {app_res}");

    imap.write_all(b"D8 UID MOVE 2 Trash\r\n").await.unwrap();
    let move_res = imap_read_until_tag(&mut imap, "D8").await;
    assert!(move_res.contains("* 2 EXPUNGE"), "move: {move_res}");
    assert!(move_res.contains("D8 OK [COPYUID "), "move: {move_res}");

    // 5. IDLE real-time wakeup (* 2 EXISTS) + DONE.
    imap.write_all(b"E1 IDLE\r\n").await.unwrap();
    let idling = imap_read_line(&mut imap).await;
    assert!(idling.starts_with("+ "), "expected + idling, got: {idling}");

    // Ingest a new message into Alice INBOX and send MailboxSignal::Arrived.
    let msg3 = b"From: push@example.test\r\nSubject: RealTime\r\nMessage-ID: <rt1@example.test>\r\n\r\nPush!\r\n";
    let ingested = env
        .store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: env.alice_mbx_id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: msg3.to_vec(),
            idempotency_key: None,
            received_at: 1_700_000_005_000,
            is_seen: false,
            is_flagged: false,
            is_draft: false,
            is_answered: false,
            ai_generated: false,
            label_ids: vec![],
            limits: MimeLimits::default(),
        })
        .await
        .unwrap();
    let _ = env.signal_tx.send(MailboxSignal::Arrived {
        mailbox_id: env.alice_mbx_id.clone(),
        modseq: ingested.modseq,
    });

    let exists_line = imap_read_line(&mut imap).await;
    assert_eq!(exists_line.trim(), "* 2 EXISTS");

    imap.write_all(b"DONE\r\n").await.unwrap();
    let done_res = imap_read_until_tag(&mut imap, "E1").await;
    assert!(done_res.contains("E1 OK"), "done: {done_res}");

    // Test CONDSTORE CHANGEDSINCE and STORE +FLAGS (\Deleted) + EXPUNGE.
    imap.write_all(b"E2 UID FETCH 1:* (FLAGS MODSEQ) (CHANGEDSINCE 1)\r\n")
        .await
        .unwrap();
    let cs_res = imap_read_until_tag(&mut imap, "E2").await;
    assert!(cs_res.contains("MODSEQ ("), "changedSince: {cs_res}");

    imap.write_all(b"E3 STORE 2 +FLAGS (\\Deleted)\r\n")
        .await
        .unwrap();
    let _ = imap_read_until_tag(&mut imap, "E3").await;
    imap.write_all(b"E4 EXPUNGE\r\n").await.unwrap();
    let exp_res = imap_read_until_tag(&mut imap, "E4").await;
    assert!(exp_res.contains("* 2 EXPUNGE"), "expunge: {exp_res}");

    // 6. AuthRevokedEvent disconnects active IMAP session cleanly with * BYE.
    let _ = env.signal_tx.send(MailboxSignal::AuthRevoked {
        workspace_id: Some("ws-1".to_string()),
        event: bus::AuthRevokedEvent {
            user_id: Some("user-alice".to_string()),
            mailbox_id: None,
            reason: "App password revoked".to_string(),
        },
    });
    let bye_line = imap_read_line(&mut imap).await;
    assert!(bye_line.contains("* BYE"), "expected BYE, got: {bye_line}");
}
