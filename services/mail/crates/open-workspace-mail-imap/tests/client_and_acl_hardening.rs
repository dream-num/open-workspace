//! Mox / Cyrus Cassandane-inspired IMAP4rev1 & Submission 587 hardening suite:
//! - Port 143 STARTTLS + LOGINDISABLED plaintext protection
//! - Mark Crispin-style 4-level MIME Torture Test (nested message/rfc822 + RFC 3501 §7.4.2 ENVELOPE groups)
//! - Apple Mail, Mozilla Thunderbird, and Microsoft Outlook real command sequence replay
//! - Shared mailbox (`Shared/`) read-only ACL matrix, cross-tenant isolation, live credential
//!   revocation kickout, and Submission 587 sender anti-spoofing.

use async_trait::async_trait;
use base64::Engine as _;
use open_workspace_mail_imap::{
    ImapConfig, ImapServer, MailboxSignal, SubmissionConfig, SubmissionServer, SubmissionSink,
};
use open_workspace_mail_mime::MimeLimits;
use open_workspace_mail_model::api::{CreateMailboxRequest, DomainProvisionRequest};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
    OutboundRelayPolicy,
};
use open_workspace_mail_model::{
    AuthorizedMailbox, FolderRole, GatewayAuthRequest, GatewayAuthResponse, GatewayRouteRequest,
    GatewayRouteResponse, MailError, MailboxKind, SendOutcome,
};
use open_workspace_mail_store::repo::messages::IngestMessageInput;
use open_workspace_mail_store::{DbPool, DkimKeySealer, LocalBlobStore, MailStore};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};
use tokio_rustls::TlsConnector;

const DDL: &str = r#"
CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE mail_blobs (blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd', raw_size INTEGER NOT NULL, stored_size INTEGER NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1, unreferenced_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE mail_domains (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain TEXT NOT NULL UNIQUE, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL, dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL, dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT, outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mail_mailboxes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain_id TEXT NOT NULL, address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT, version INTEGER NOT NULL DEFAULT 1, modseq INTEGER NOT NULL DEFAULT 1, quota_bytes INTEGER NOT NULL DEFAULT 10737418240, used_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mail_folders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT, parent_id TEXT, uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1, total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name));
CREATE TABLE mail_threads (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, subject_norm TEXT NOT NULL DEFAULT '', last_received_at INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE mail_messages (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, thread_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, idempotency_key TEXT, in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]', from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', received_at INTEGER NOT NULL, sent_at INTEGER, sent_offset TEXT, languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0, is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0, is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0, ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL, raw_size INTEGER NOT NULL, modseq INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE mail_message_folders (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, folder_id TEXT NOT NULL, message_id TEXT NOT NULL, imap_uid INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid));
CREATE TABLE mail_labels (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, UNIQUE (mailbox_id, name));
CREATE TABLE mail_message_labels (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, message_id TEXT NOT NULL, label_id TEXT NOT NULL, PRIMARY KEY (message_id, label_id));
CREATE TABLE mail_drafts (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]', attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}', ai_generated INTEGER NOT NULL DEFAULT 0, saved_at INTEGER NOT NULL);
CREATE TABLE mail_attachments (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, message_id TEXT NOT NULL, part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0, blob_key TEXT NOT NULL);
CREATE TABLE mail_outbox_queue (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, mailbox_id TEXT, rfc_message_id TEXT NOT NULL, env_id TEXT NOT NULL, mail_from TEXT NOT NULL, rcpt_to TEXT NOT NULL, rcpt_domain TEXT NOT NULL, raw_blob_key TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempt_count INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, lease_owner TEXT, lease_until INTEGER, remote_host TEXT, last_smtp_code INTEGER, last_smtp_reply TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mail_delivery_events (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, queue_id TEXT, rfc_message_id TEXT NOT NULL, recipient TEXT NOT NULL, status TEXT NOT NULL, smtp_code INTEGER, smtp_reply TEXT, remote_host TEXT, attempt INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
"#;

struct NoopSink;

#[async_trait]
impl SubmissionSink for NoopSink {
    async fn submit_raw_submission(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: &[String],
        _: &[u8],
        _: Option<OutboundRelayPolicy>,
    ) -> Result<SendOutcome, MailError> {
        Ok(SendOutcome {
            send: "sub-1".to_string(),
            message_id: "<sub-1@example.test>".to_string(),
            submission: Some("queued".to_string()),
            state: "queued".to_string(),
            recipients: vec![],
            found: Some(false),
            env_id: Some("env-1".to_string()),
        })
    }
}

#[derive(Default)]
struct DynamicGateway {
    users: Mutex<HashMap<(String, String), GatewayAuthEnvelope>>,
}

#[async_trait]
impl GatewayClient for DynamicGateway {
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
        if let Some(env) = self
            .users
            .lock()
            .unwrap()
            .get(&(req.username.to_ascii_lowercase(), req.secret.clone()))
            .cloned()
        {
            return Ok(env);
        }
        Ok(GatewayAuthEnvelope {
            auth: GatewayAuthResponse {
                ok: false,
                workspace_id: None,
                user_id: None,
                mailboxes: vec![],
                reason: Some("Invalid or revoked credentials".to_string()),
            },
            outbound_policy: None,
            security_policy: None,
        })
    }

    async fn events_arrived(&self, _: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
    }
}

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

fn build_tls() -> (Arc<rustls::ServerConfig>, Arc<rustls::ClientConfig>) {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let ck = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let cert = CertificateDer::from(ck.cert.der().to_vec());
    let key = PrivateKeyDer::try_from(ck.key_pair.serialize_der()).unwrap();
    let srv = Arc::new(
        rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .unwrap(),
    );
    let cli = Arc::new(
        rustls::ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoVerify))
            .with_no_client_auth(),
    );
    (srv, cli)
}

struct ImapConn<S> {
    reader: BufReader<tokio::io::ReadHalf<S>>,
    writer: tokio::io::WriteHalf<S>,
    tag_seq: u32,
}

impl<S: AsyncRead + AsyncWrite + Unpin> ImapConn<S> {
    async fn from_stream(stream: S) -> Self {
        let (r, w) = tokio::io::split(stream);
        let mut c = Self {
            reader: BufReader::new(r),
            writer: w,
            tag_seq: 1,
        };
        let mut greeting = String::new();
        c.reader.read_line(&mut greeting).await.unwrap();
        assert!(greeting.starts_with("* OK"), "bad greeting: {greeting}");
        c
    }

    async fn read_line(&mut self) -> String {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(5), self.reader.read_line(&mut line))
            .await
            .expect("IMAP read timeout")
            .unwrap();
        assert!(n > 0, "unexpected EOF");
        line
    }

    async fn read_until_tag(&mut self, tag: &str) -> (String, Vec<String>) {
        let mut untagged = Vec::new();
        loop {
            let mut line = self.read_line().await;
            if let Some(rest) = line.trim_end_matches(['\r', '\n']).strip_suffix('}') {
                if let Some(open) = rest.rfind('{') {
                    if let Ok(len) = rest[open + 1..].parse::<usize>() {
                        let mut lit = vec![0u8; len];
                        self.reader.read_exact(&mut lit).await.unwrap();
                        line.push_str(&String::from_utf8_lossy(&lit));
                        let tail = self.read_line().await;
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
        let tag = format!("H{:04}", self.tag_seq);
        self.tag_seq += 1;
        self.writer
            .write_all(format!("{tag} {body}\r\n").as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        self.read_until_tag(&tag).await
    }

    async fn append(&mut self, folder: &str, flags: &str, raw: &[u8]) -> (String, Vec<String>) {
        let tag = format!("H{:04}", self.tag_seq);
        self.tag_seq += 1;
        let flag_part = if flags.is_empty() {
            String::new()
        } else {
            format!(" ({flags})")
        };
        self.writer
            .write_all(
                format!("{tag} APPEND \"{folder}\"{flag_part} {{{}}}\r\n", raw.len()).as_bytes(),
            )
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        let cont = self.read_line().await;
        if !cont.starts_with('+') {
            return (cont, vec![]);
        }
        self.writer.write_all(raw).await.unwrap();
        self.writer.write_all(b"\r\n").await.unwrap();
        self.writer.flush().await.unwrap();
        self.read_until_tag(&tag).await
    }
}

async fn connect_imaps(
    addr: SocketAddr,
    tls: Arc<rustls::ClientConfig>,
) -> ImapConn<tokio_rustls::client::TlsStream<TcpStream>> {
    let tcp = TcpStream::connect(addr).await.unwrap();
    let stream = TlsConnector::from(tls)
        .connect(ServerName::try_from("localhost").unwrap(), tcp)
        .await
        .unwrap();
    ImapConn::from_stream(stream).await
}

struct Env {
    _dir: tempfile::TempDir,
    store: Arc<MailStore>,
    gw: Arc<DynamicGateway>,
    imaps_addr: SocketAddr,
    starttls_addr: SocketAddr,
    sub_addr: SocketAddr,
    tls_client: Arc<rustls::ClientConfig>,
    alice_id: String,
    team_id: String,
    shutdown_tx: watch::Sender<bool>,
}

impl Env {
    async fn start(reauth_interval: Duration) -> Self {
        let dir = tempdir().unwrap();
        let db = DbPool::connect(dir.path().join("hardening.db").to_str().unwrap())
            .await
            .unwrap();
        if let DbPool::Sqlite(ref pool) = db {
            sqlx::raw_sql(DDL).execute(pool).await.unwrap();
            sqlx::query(
                "INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-1', 'TenantA', 1, 'admin')",
            )
            .execute(pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-2', 'TenantB', 1, 'admin')",
            )
            .execute(pool)
            .await
            .unwrap();
        }
        let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
        let store = Arc::new(MailStore::new(
            db,
            blobs,
            Arc::new(DkimKeySealer::ephemeral_test()),
            Arc::new(NoopMailEventSink),
        ));
        store
            .provision_domain(&DomainProvisionRequest {
                workspace_id: "ws-1".to_string(),
                domain: "example.test".to_string(),
                dkim_selector: None,
                dkim_alg: None,
            })
            .await
            .unwrap();
        store
            .provision_domain(&DomainProvisionRequest {
                workspace_id: "ws-2".to_string(),
                domain: "tenant-b.test".to_string(),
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
        let team = store
            .create_mailbox(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "team@example.test".to_string(),
                kind: MailboxKind::Shared,
                display_name: Some("Team".to_string()),
                quota_bytes: None,
            })
            .await
            .unwrap();
        let _other = store
            .create_mailbox(&CreateMailboxRequest {
                workspace_id: "ws-2".to_string(),
                domain_id: None,
                address: "other@tenant-b.test".to_string(),
                kind: MailboxKind::Personal,
                display_name: Some("Other".to_string()),
                quota_bytes: None,
            })
            .await
            .unwrap();

        let gw = Arc::new(DynamicGateway::default());
        gw.users.lock().unwrap().insert(
            ("alice@example.test".to_string(), "pass".to_string()),
            GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok: true,
                    workspace_id: Some("ws-1".to_string()),
                    user_id: Some("u-alice".to_string()),
                    mailboxes: vec![
                        AuthorizedMailbox {
                            mailbox_id: alice.id.clone(),
                            address: "alice@example.test".to_string(),
                            kind: MailboxKind::Personal,
                            can_read: true,
                            can_send_as: true,
                        },
                        AuthorizedMailbox {
                            mailbox_id: team.id.clone(),
                            address: "team@example.test".to_string(),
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
        );

        let (tls_server, tls_client) = build_tls();
        let imaps_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let imaps_addr = imaps_listener.local_addr().unwrap();
        let starttls_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let starttls_addr = starttls_listener.local_addr().unwrap();
        let sub_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sub_addr = sub_listener.local_addr().unwrap();

        let (signal_tx, _) = broadcast::channel::<MailboxSignal>(128);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let imap_srv = ImapServer::new(
            ImapConfig {
                tls_bind: Some(imaps_addr),
                starttls_bind: Some(starttls_addr),
                tls: Arc::clone(&tls_server),
                max_idle_connections_per_mailbox: 16,
                max_message_bytes: 2 * 1024 * 1024,
                idle_poll_interval: Duration::from_millis(50),
                reauth_interval,
                allow_plain_over_loopback_in_test: false,
            },
            Arc::clone(&store),
            Arc::clone(&gw) as Arc<dyn GatewayClient>,
            signal_tx.clone(),
        );
        let rx1 = shutdown_rx.clone();
        tokio::spawn(async move {
            let _ = imap_srv
                .serve_listeners(Some(imaps_listener), Some(starttls_listener), rx1)
                .await;
        });

        let sub_srv = SubmissionServer::new(
            SubmissionConfig {
                starttls_bind: Some(sub_addr),
                tls_bind: None,
                tls: tls_server,
                ehlo_domain: "mail.example.test".to_string(),
                max_message_bytes: 2 * 1024 * 1024,
                reauth_interval,
                allow_plain_over_loopback_in_test: false,
            },
            Arc::clone(&gw) as Arc<dyn GatewayClient>,
            Arc::new(NoopSink),
            signal_tx,
        );
        tokio::spawn(async move {
            let _ = sub_srv
                .serve_listeners(Some(sub_listener), None, shutdown_rx)
                .await;
        });

        Self {
            _dir: dir,
            store,
            gw,
            imaps_addr,
            starttls_addr,
            sub_addr,
            tls_client,
            alice_id: alice.id,
            team_id: team.id,
            shutdown_tx,
        }
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
    }
}

#[tokio::test]
async fn imap_143_starttls_logindisabled_and_tls_upgrade() {
    let env = Env::start(Duration::from_secs(300)).await;
    let tcp = TcpStream::connect(env.starttls_addr).await.unwrap();
    let mut plain = ImapConn::from_stream(tcp).await;

    // RFC 2595 / RFC 3501: plaintext port 143 must advertise STARTTLS + LOGINDISABLED
    let (cap_resp, cap_lines) = plain.cmd("CAPABILITY").await;
    assert!(cap_resp.contains(" OK "));
    let caps = cap_lines.join(" ");
    assert!(
        caps.contains("STARTTLS"),
        "port 143 must advertise STARTTLS: {caps}"
    );
    assert!(
        caps.contains("LOGINDISABLED"),
        "port 143 must advertise LOGINDISABLED before TLS: {caps}"
    );

    // LOGIN before STARTTLS must be rejected
    let (bad_login, _) = plain.cmd("LOGIN \"alice@example.test\" \"pass\"").await;
    assert!(
        bad_login.contains(" NO ") || bad_login.contains(" BAD "),
        "plaintext LOGIN before STARTTLS must be refused: {bad_login}"
    );

    // Upgrade via STARTTLS
    let (st_resp, _) = plain.cmd("STARTTLS").await;
    assert!(st_resp.contains(" OK "), "STARTTLS must succeed: {st_resp}");

    // Reunite stream and perform TLS handshake
    let ImapConn { reader, writer, .. } = plain;
    let tcp_stream = reader.into_inner().unsplit(writer);
    let tls_stream = TlsConnector::from(env.tls_client.clone())
        .connect(ServerName::try_from("localhost").unwrap(), tcp_stream)
        .await
        .expect("STARTTLS handshake failed");
    let (r, w) = tokio::io::split(tls_stream);
    let mut tls = ImapConn {
        reader: BufReader::new(r),
        writer: w,
        tag_seq: 10,
    };

    // After STARTTLS: LOGINDISABLED and STARTTLS must disappear; LOGIN succeeds; duplicate STARTTLS fails
    let (_, caps_after) = tls.cmd("CAPABILITY").await;
    let caps_after_str = caps_after.join(" ");
    assert!(
        !caps_after_str.contains("LOGINDISABLED") && !caps_after_str.contains("STARTTLS"),
        "post-STARTTLS capabilities must drop LOGINDISABLED/STARTTLS: {caps_after_str}"
    );
    let (dup_st, _) = tls.cmd("STARTTLS").await;
    assert!(
        dup_st.contains(" BAD ") || dup_st.contains(" NO "),
        "duplicate STARTTLS must be rejected: {dup_st}"
    );
    let (ok_login, _) = tls.cmd("LOGIN \"alice@example.test\" \"pass\"").await;
    assert!(
        ok_login.contains(" OK "),
        "LOGIN over STARTTLS must succeed: {ok_login}"
    );
}

#[tokio::test]
async fn mime_torture_test_envelope_groups_and_nested_rfc822_part_paths() {
    let env = Env::start(Duration::from_secs(300)).await;
    let mut c = connect_imaps(env.imaps_addr, env.tls_client.clone()).await;
    assert!(c
        .cmd("LOGIN \"alice@example.test\" \"pass\"")
        .await
        .0
        .contains(" OK "));

    // Mark Crispin-style 4-level MIME Torture message:
    // - RFC 5322 group addresses (Undisclosed-recipients:; + named Engineering group)
    // - RFC 2047 CJK subject + sender
    // - multipart/mixed ->
    //   [1] multipart/alternative -> [1.1] text/plain, [1.2] text/html
    //   [2] message/rfc822 -> nested multipart/mixed -> [2.1] text/plain, [2.2] application/pdf (base64)
    //   [3] application/octet-stream attachment
    let inner_pdf_b64 = base64::engine::general_purpose::STANDARD.encode(b"%PDF-1.7 INNER-DOC");
    let outer_bin_b64 = base64::engine::general_purpose::STANDARD.encode(b"BIN-OUTER-9988");
    let torture = format!(
        concat!(
            "From: =?UTF-8?B?5byg5LiJ?= <zhang@example.test> (Sender Comment)\r\n",
            "To: Undisclosed-recipients:;\r\n",
            "Cc: Engineering: eng1@example.test, \"Bob\" <eng2@example.test>;\r\n",
            "Subject: =?UTF-8?B?5rWL6K+V5ZCN56ew?=: Torture MIME\r\n",
            "Date: Sat, 12 Dec 2026 14:00:00 +0000\r\n",
            "Message-ID: <torture-outer@example.test>\r\n",
            "In-Reply-To: <parent-01@example.test>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=\"OUTER\"\r\n",
            "\r\n",
            "--OUTER\r\n",
            "Content-Type: multipart/alternative; boundary=\"ALT\"\r\n",
            "\r\n",
            "--ALT\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "\r\n",
            "PLAIN-LEVEL-1-1\r\n",
            "--ALT\r\n",
            "Content-Type: text/html; charset=utf-8\r\n",
            "\r\n",
            "<p>HTML-LEVEL-1-2 你好</p>\r\n",
            "--ALT--\r\n",
            "--OUTER\r\n",
            "Content-Type: message/rfc822\r\n",
            "Content-Disposition: inline\r\n",
            "\r\n",
            "From: inner-author@example.test\r\n",
            "To: alice@example.test\r\n",
            "Subject: Forwarded Nested Message\r\n",
            "Date: Fri, 11 Dec 2026 09:00:00 +0000\r\n",
            "Message-ID: <torture-inner@example.test>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=\"INNER\"\r\n",
            "\r\n",
            "--INNER\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "\r\n",
            "NESTED-RFC822-PLAIN-2-1\r\n",
            "--INNER\r\n",
            "Content-Type: application/pdf; name=\"spec.pdf\"\r\n",
            "Content-Disposition: attachment; filename=\"spec.pdf\"\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "{pdf}\r\n",
            "--INNER--\r\n",
            "--OUTER\r\n",
            "Content-Type: application/octet-stream; name=\"blob.bin\"\r\n",
            "Content-Disposition: attachment; filename=\"blob.bin\"\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "{bin}\r\n",
            "--OUTER--\r\n"
        ),
        pdf = inner_pdf_b64,
        bin = outer_bin_b64
    );

    let (app_resp, _) = c.append("INBOX", "\\Seen", torture.as_bytes()).await;
    assert!(
        app_resp.contains(" OK "),
        "torture APPEND failed: {app_resp}"
    );
    assert!(c.cmd("SELECT INBOX").await.0.contains(" OK "));

    // Verify ENVELOPE RFC 3501 §7.4.2 group syntax + nested message/rfc822 BODYSTRUCTURE
    let (r_eb, l_eb) = c.cmd("FETCH 1 (ENVELOPE BODYSTRUCTURE)").await;
    assert!(r_eb.contains(" OK "));
    let eb = l_eb.join("");
    assert!(
        eb.contains("(NIL NIL \"Undisclosed-recipients\" NIL)(NIL NIL NIL NIL)")
            || eb.contains("(NIL NIL \"Undisclosed-recipients\" NIL) (NIL NIL NIL NIL)"),
        "ENVELOPE must encode empty RFC 5322 group per RFC 3501 §7.4.2: {eb}"
    );
    assert!(
        eb.contains("(NIL NIL \"Engineering\" NIL)"),
        "ENVELOPE must encode named RFC 5322 group start: {eb}"
    );
    assert!(
        eb.contains("eng1") && eb.contains("eng2"),
        "ENVELOPE must include group member addresses: {eb}"
    );
    assert!(
        eb.contains("\"MESSAGE\" \"RFC822\"") && eb.contains("Forwarded Nested Message"),
        "BODYSTRUCTURE must include recursive message/rfc822 envelope: {eb}"
    );
    assert!(
        eb.contains("spec.pdf") && eb.contains("blob.bin"),
        "BODYSTRUCTURE must surface nested and outer filenames: {eb}"
    );

    // Verify deep part-path extraction at every nesting level
    let (r11, l11) = c.cmd("FETCH 1 (BODY.PEEK[1.1])").await;
    assert!(r11.contains(" OK ") && l11.join("").contains("PLAIN-LEVEL-1-1"));

    let (r12, l12) = c.cmd("FETCH 1 (BODY.PEEK[1.2])").await;
    assert!(r12.contains(" OK ") && l12.join("").contains("HTML-LEVEL-1-2"));

    let (r2h, l2h) = c.cmd("FETCH 1 (BODY.PEEK[2.HEADER])").await;
    assert!(r2h.contains(" OK ") && l2h.join("").contains("Forwarded Nested Message"));

    let (r21, l21) = c.cmd("FETCH 1 (BODY.PEEK[2.1])").await;
    assert!(r21.contains(" OK ") && l21.join("").contains("NESTED-RFC822-PLAIN-2-1"));

    let (r22, l22) = c.cmd("FETCH 1 (BODY.PEEK[2.2])").await;
    assert!(r22.contains(" OK ") && l22.join("").contains(&inner_pdf_b64));

    let (r3, l3) = c.cmd("FETCH 1 (BODY.PEEK[3])").await;
    assert!(r3.contains(" OK ") && l3.join("").contains(&outer_bin_b64));
}

#[tokio::test]
async fn desktop_clients_apple_mail_thunderbird_outlook_command_replay() {
    let env = Env::start(Duration::from_secs(300)).await;

    // --- 1. Apple Mail / iOS Mail command flow ---
    let mut apple = connect_imaps(env.imaps_addr, env.tls_client.clone()).await;
    let (id_resp, id_lines) = apple
        .cmd("ID (\"name\" \"Apple Mail\" \"version\" \"18.0\" \"os\" \"macOS\")")
        .await;
    assert!(id_resp.contains(" OK ") && id_lines.join("").contains("* ID"));
    assert!(apple
        .cmd("LOGIN \"alice@example.test\" \"pass\"")
        .await
        .0
        .contains(" OK "));
    assert!(apple.cmd("NAMESPACE").await.0.contains(" OK "));
    let (lu_resp, lu_lines) = apple.cmd("LIST \"\" \"*\"").await;
    assert!(lu_resp.contains(" OK "), "LIST failed: {lu_resp}");
    let lu = lu_lines.join(" ");
    assert!(
        lu.contains("\\Sent")
            && lu.contains("\\Trash")
            && lu.contains("\\Drafts")
            && lu.contains("\\Junk")
            && lu.contains("\\Archive"),
        "SPECIAL-USE attributes missing from LIST: {lu}"
    );

    let sample = b"From: sender@example.test\r\nTo: alice@example.test\r\nSubject: Client Replay\r\nDate: Sat, 12 Dec 2026 15:00:00 +0000\r\nMessage-ID: <replay-1@example.test>\r\n\r\nHello desktop client\r\n";
    assert!(apple.append("INBOX", "", sample).await.0.contains(" OK "));
    assert!(apple
        .cmd("SELECT INBOX (CONDSTORE)")
        .await
        .0
        .contains(" OK "));
    let (af_resp, af_lines) = apple
        .cmd("UID FETCH 1:* (INTERNALDATE UID RFC822.SIZE FLAGS BODY.PEEK[HEADER.FIELDS (DATE FROM TO CC SUBJECT MESSAGE-ID REFERENCES CONTENT-TYPE IN-REPLY-TO REPLY-TO)])")
        .await;
    assert!(
        af_resp.contains(" OK "),
        "Apple Mail header fetch failed: {af_resp}"
    );
    let af = af_lines.join("");
    assert!(
        af.contains("INTERNALDATE") && af.contains("RFC822.SIZE") && af.contains("Client Replay"),
        "Apple Mail fetch missing fields: {af}"
    );

    // Rapid IDLE + DONE cycle
    apple.writer.write_all(b"IDLE1 IDLE\r\n").await.unwrap();
    apple.writer.flush().await.unwrap();
    let idling = apple.read_line().await;
    assert!(
        idling.starts_with('+'),
        "expected IDLE continuation: {idling}"
    );
    apple.writer.write_all(b"DONE\r\n").await.unwrap();
    apple.writer.flush().await.unwrap();
    let (done_resp, _) = apple.read_until_tag("IDLE1").await;
    assert!(done_resp.contains(" OK "), "IDLE DONE failed: {done_resp}");

    // --- 2. Mozilla Thunderbird hierarchical folders + SUBSCRIBE / LSUB / UNSUBSCRIBE ---
    let mut tb = connect_imaps(env.imaps_addr, env.tls_client.clone()).await;
    assert!(tb
        .cmd("LOGIN \"alice@example.test\" \"pass\"")
        .await
        .0
        .contains(" OK "));
    assert!(tb.cmd("CREATE \"Work/2026\"").await.0.contains(" OK "));
    assert!(tb.cmd("SUBSCRIBE \"INBOX\"").await.0.contains(" OK "));
    assert!(tb.cmd("SUBSCRIBE \"Work/2026\"").await.0.contains(" OK "));
    let (lsub_r, lsub_l) = tb.cmd("LSUB \"\" \"*\"").await;
    assert!(lsub_r.contains(" OK "));
    let lsub_s = lsub_l.join("\n");
    assert!(
        lsub_s.contains("INBOX") && lsub_s.contains("Work/2026") && !lsub_s.contains("Trash"),
        "LSUB must return only subscribed folders once subscriptions exist: {lsub_s}"
    );
    assert!(tb.cmd("UNSUBSCRIBE \"Work/2026\"").await.0.contains(" OK "));
    assert!(tb
        .cmd("RENAME \"Work/2026\" \"Work/Archive2026\"")
        .await
        .0
        .contains(" OK "));
    let (st_r, st_l) = tb
        .cmd("STATUS \"Work/Archive2026\" (MESSAGES UNSEEN UIDNEXT)")
        .await;
    assert!(st_r.contains(" OK ") && st_l.join("").contains("MESSAGES 0"));
    assert!(tb
        .cmd("DELETE \"Work/Archive2026\"")
        .await
        .0
        .contains(" OK "));

    // --- 3. Microsoft Outlook 2-step AUTHENTICATE PLAIN + Sent APPEND + UID MOVE ---
    let mut outlook = connect_imaps(env.imaps_addr, env.tls_client.clone()).await;
    outlook
        .writer
        .write_all(b"OUT1 AUTHENTICATE PLAIN\r\n")
        .await
        .unwrap();
    outlook.writer.flush().await.unwrap();
    let cont = outlook.read_line().await;
    assert!(
        cont.starts_with('+'),
        "expected AUTH PLAIN challenge: {cont}"
    );
    let creds = base64::engine::general_purpose::STANDARD.encode("\0alice@example.test\0pass");
    outlook
        .writer
        .write_all(format!("{creds}\r\n").as_bytes())
        .await
        .unwrap();
    outlook.writer.flush().await.unwrap();
    let (auth_ok, _) = outlook.read_until_tag("OUT1").await;
    assert!(
        auth_ok.contains(" OK "),
        "Outlook AUTH PLAIN failed: {auth_ok}"
    );
    assert!(outlook
        .append("Sent", "\\Seen", sample)
        .await
        .0
        .contains(" OK "));
    assert!(outlook.cmd("SELECT INBOX").await.0.contains(" OK "));
    assert!(outlook.cmd("UID MOVE 1 Trash").await.0.contains(" OK "));
}

#[tokio::test]
async fn shared_mailbox_acl_matrix_credential_revocation_and_submission_anti_spoof() {
    let env = Env::start(Duration::from_millis(120)).await;

    // Seed one message into Shared/team@example.test
    env.store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: env.team_id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: b"From: ext@remote.test\r\nTo: team@example.test\r\nSubject: Shared Ticket\r\nMessage-ID: <team-1@remote.test>\r\n\r\nRead-only shared mail\r\n".to_vec(),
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

    // 1. Shared mailbox read-only ACL matrix & cross-tenant isolation
    let mut c = connect_imaps(env.imaps_addr, env.tls_client.clone()).await;
    assert!(c
        .cmd("LOGIN \"alice@example.test\" \"pass\"")
        .await
        .0
        .contains(" OK "));

    let (lr, ll) = c.cmd("LIST \"\" \"Shared/*\"").await;
    assert!(lr.contains(" OK "));
    let shared_list = ll.join("\n");
    assert!(
        shared_list.contains("Shared/team@example.test/INBOX"),
        "Alice must see authorized shared mailbox: {shared_list}"
    );
    assert!(
        !shared_list.contains("tenant-b.test"),
        "Alice must NEVER see TenantB mailbox: {shared_list}"
    );

    // Cross-tenant SELECT must fail
    let (xt, _) = c.cmd("SELECT \"Shared/other@tenant-b.test/INBOX\"").await;
    assert!(
        xt.contains(" NO "),
        "cross-tenant SELECT must be refused: {xt}"
    );

    // Selecting read-only Shared mailbox opens READ-ONLY; reads work, ALL mutations return [NOPERM]
    let (sel_r, _) = c.cmd("SELECT \"Shared/team@example.test/INBOX\"").await;
    assert!(
        sel_r.contains(" OK ") && sel_r.contains("READ-ONLY"),
        "read-only delegate SELECT must return [READ-ONLY]: {sel_r}"
    );
    let (fr, fl) = c.cmd("FETCH 1 (BODY.PEEK[TEXT])").await;
    assert!(fr.contains(" OK ") && fl.join("").contains("Read-only shared mail"));

    for mutate_cmd in [
        "STORE 1 +FLAGS (\\Seen)",
        "UID MOVE 1 INBOX",
        "EXPUNGE",
        "UID EXPUNGE 1",
        "CREATE \"Shared/team@example.test/Hack\"",
        "DELETE \"Shared/team@example.test/INBOX\"",
        "RENAME \"Shared/team@example.test/INBOX\" \"Hacked\"",
    ] {
        let (mr, _) = c.cmd(mutate_cmd).await;
        assert!(
            mr.contains(" NO ") && mr.contains("NOPERM"),
            "read-only shared mailbox command `{mutate_cmd}` must return NO [NOPERM], got: {mr}"
        );
    }
    let (app_ro, _) = c
        .append(
            "Shared/team@example.test/INBOX",
            "",
            b"From: a@example.test\r\nSubject: x\r\n\r\nhack\r\n",
        )
        .await;
    assert!(
        app_ro.contains(" NO ") && app_ro.contains("NOPERM"),
        "APPEND to read-only shared mailbox must return NO [NOPERM]: {app_ro}"
    );

    // 2. Submission 587 sender anti-spoofing (team@example.test has can_send_as=false; tenant-b unauthorized)
    {
        let tcp = TcpStream::connect(env.sub_addr).await.unwrap();
        let (r, mut w) = tokio::io::split(tcp);
        let mut r = BufReader::new(r);
        let mut line = String::new();
        r.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("220"));

        w.write_all(b"EHLO client.test\r\n").await.unwrap();
        w.flush().await.unwrap();
        loop {
            line.clear();
            r.read_line(&mut line).await.unwrap();
            if line.starts_with("250 ") {
                break;
            }
        }
        w.write_all(b"STARTTLS\r\n").await.unwrap();
        w.flush().await.unwrap();
        line.clear();
        r.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("220"));

        let tcp_back = r.into_inner().unsplit(w);
        let tls_s = TlsConnector::from(env.tls_client.clone())
            .connect(ServerName::try_from("localhost").unwrap(), tcp_back)
            .await
            .unwrap();
        let (tr, mut tw) = tokio::io::split(tls_s);
        let mut tr = BufReader::new(tr);
        tw.write_all(b"EHLO client.test\r\n").await.unwrap();
        tw.flush().await.unwrap();
        loop {
            line.clear();
            tr.read_line(&mut line).await.unwrap();
            if line.starts_with("250 ") {
                break;
            }
        }
        let plain_b64 =
            base64::engine::general_purpose::STANDARD.encode("\0alice@example.test\0pass");
        tw.write_all(format!("AUTH PLAIN {plain_b64}\r\n").as_bytes())
            .await
            .unwrap();
        tw.flush().await.unwrap();
        line.clear();
        tr.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("235"), "Submission AUTH failed: {line}");

        // Spoofing read-only shared mailbox address must be rejected!
        tw.write_all(b"MAIL FROM:<team@example.test>\r\n")
            .await
            .unwrap();
        tw.flush().await.unwrap();
        line.clear();
        tr.read_line(&mut line).await.unwrap();
        assert!(
            line.starts_with("550") || line.starts_with("553"),
            "Submission must reject MAIL FROM without can_send_as: {line}"
        );

        // Spoofing another tenant's address must be rejected!
        tw.write_all(b"MAIL FROM:<other@tenant-b.test>\r\n")
            .await
            .unwrap();
        tw.flush().await.unwrap();
        line.clear();
        tr.read_line(&mut line).await.unwrap();
        assert!(
            line.starts_with("550") || line.starts_with("553"),
            "Submission must reject cross-tenant MAIL FROM: {line}"
        );
    }

    // 3. Live credential revocation kickout on active IMAP connection
    let _ = env.alice_id;
    env.gw
        .users
        .lock()
        .unwrap()
        .remove(&("alice@example.test".to_string(), "pass".to_string()));
    tokio::time::sleep(Duration::from_millis(260)).await;

    // Server's reauth_tick must emit * BYE and drop the revoked session
    let mut kicked = false;
    let mut buf = String::new();
    let res = tokio::time::timeout(Duration::from_secs(2), async {
        // Sending NOOP triggers any remaining socket read/EOF if BYE wasn't already buffered
        let _ = c.writer.write_all(b"REV1 NOOP\r\n").await;
        let _ = c.writer.flush().await;
        loop {
            buf.clear();
            match c.reader.read_line(&mut buf).await {
                Ok(0) => {
                    kicked = true;
                    break;
                }
                Ok(_) => {
                    if buf.contains("* BYE") || buf.contains("revoked") || buf.contains(" NO ") {
                        kicked = true;
                        break;
                    }
                }
                Err(_) => {
                    kicked = true;
                    break;
                }
            }
        }
    })
    .await;
    assert!(
        res.is_ok() && kicked,
        "revoked IMAP session must be terminated after reauth_interval; last line: {buf}"
    );
}
