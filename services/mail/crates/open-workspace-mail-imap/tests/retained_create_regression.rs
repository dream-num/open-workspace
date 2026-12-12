use async_trait::async_trait;
use open_workspace_mail_imap::{ImapConfig, ImapServer, MailboxSignal};
use open_workspace_mail_model::api::{
    CreateMailboxRequest, DomainProvisionRequest, PatchMailboxRequest,
};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
};
use open_workspace_mail_model::{
    AuthorizedMailbox, GatewayAuthRequest, GatewayAuthResponse, GatewayRouteRequest, MailError,
    MailboxKind, MailboxStatus,
};
use open_workspace_mail_store::{DbPool, DkimKeySealer, LocalBlobStore, MailStore};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};
use tokio_rustls::TlsConnector;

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
            SignatureScheme::ECDSA_NISTP256_SHA256,
            SignatureScheme::ED25519,
            SignatureScheme::RSA_PKCS1_SHA256,
        ]
    }
}

struct RetainedPersonalGw {
    mailbox: AuthorizedMailbox,
}

#[async_trait]
impl GatewayClient for RetainedPersonalGw {
    async fn route(&self, _req: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        unreachable!()
    }

    async fn auth(&self, _req: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError> {
        Ok(GatewayAuthEnvelope {
            auth: GatewayAuthResponse {
                ok: true,
                workspace_id: Some("ws-1".to_string()),
                user_id: Some("alice".to_string()),
                mailboxes: vec![self.mailbox.clone()],
                reason: None,
            },
            outbound_policy: None,
            security_policy: None,
        })
    }

    async fn events_arrived(&self, _event: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
    }
}

#[tokio::test]
async fn imap_create_must_reject_retained_personal_mailbox() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let tls_srv = Arc::new(
        rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from(cert.cert.der().to_vec())],
                PrivateKeyDer::try_from(cert.key_pair.serialize_der()).unwrap(),
            )
            .unwrap(),
    );
    let tls_cli = Arc::new(
        rustls::ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoVerifyCert))
            .with_no_client_auth(),
    );

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("imap-retained.sqlite");
    {
        let opts = SqliteConnectOptions::from_str(&format!("sqlite://{}", db_path.display()))
            .unwrap()
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new().connect_with(opts).await.unwrap();
        sqlx::raw_sql(
            r#"
            CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
            INSERT INTO schema_migrations VALUES (845, 'mail_native_search', 1);
            CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
            INSERT INTO workspaces VALUES ('ws-1', 'Workspace 1', 'invitation', 1, 'system');
            CREATE TABLE mail_blobs (blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL, raw_size INTEGER NOT NULL, stored_size INTEGER NOT NULL, ref_count INTEGER NOT NULL, unreferenced_at INTEGER, created_at INTEGER NOT NULL);
            CREATE TABLE mail_domains (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain TEXT NOT NULL UNIQUE, verified INTEGER NOT NULL, dkim_selector TEXT NOT NULL, dkim_alg TEXT NOT NULL, dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL, dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT, outbound_mode TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE mail_mailboxes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain_id TEXT NOT NULL, address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, display_name TEXT NOT NULL, text_signature TEXT NOT NULL, vacation_json TEXT, version INTEGER NOT NULL, modseq INTEGER NOT NULL, quota_bytes INTEGER NOT NULL, used_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE mail_folders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT, parent_id TEXT, uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL, total_count INTEGER NOT NULL, unread_count INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name));
            CREATE TABLE mail_drafts (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL, cc_json TEXT NOT NULL, bcc_json TEXT NOT NULL, subject TEXT NOT NULL, body_text TEXT NOT NULL, in_reply_to TEXT, references_json TEXT NOT NULL, attachments_json TEXT NOT NULL, headers_json TEXT NOT NULL, ai_generated INTEGER NOT NULL, saved_at INTEGER NOT NULL);
            "#,
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;
    }

    let store = Arc::new(MailStore::new(
        DbPool::connect(db_path.to_str().unwrap()).await.unwrap(),
        Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap()),
        Arc::new(DkimKeySealer::ephemeral_test()),
        Arc::new(NoopMailEventSink),
    ));
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "retained.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@retained.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();
    store
        .patch_mailbox(
            "ws-1",
            &alice.id,
            &PatchMailboxRequest {
                status: Some(MailboxStatus::Retained),
                display_name: None,
                text_signature: None,
                quota_bytes: None,
                version: Some(alice.version),
            },
        )
        .await
        .unwrap();

    let gw = Arc::new(RetainedPersonalGw {
        mailbox: AuthorizedMailbox {
            mailbox_id: alice.id.clone(),
            address: alice.address.clone(),
            kind: MailboxKind::Personal,
            can_read: true,
            can_send_as: true,
        },
    });
    let (sig_tx, _) = broadcast::channel::<MailboxSignal>(16);
    let (_sd_tx, sd_rx) = watch::channel(false);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(
        ImapServer::new(
            ImapConfig {
                tls_bind: Some(addr),
                starttls_bind: None,
                tls: tls_srv,
                max_idle_connections_per_mailbox: 8,
                max_message_bytes: 1024 * 1024,
                idle_poll_interval: Duration::from_secs(30),
                reauth_interval: Duration::from_secs(300),
                allow_plain_over_loopback_in_test: false,
            },
            store,
            gw,
            sig_tx,
        )
        .serve_listeners(Some(listener), None, sd_rx),
    );

    let tls = TlsConnector::from(tls_cli)
        .connect(
            ServerName::try_from("localhost").unwrap(),
            TcpStream::connect(addr).await.unwrap(),
        )
        .await
        .unwrap();
    let (ir, mut iw) = tokio::io::split(tls);
    let mut reader = BufReader::new(ir);
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();

    iw.write_all(b"A1 LOGIN alice@retained.test pw\r\n")
        .await
        .unwrap();
    iw.flush().await.unwrap();
    loop {
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        if line.starts_with("A1 ") {
            break;
        }
    }

    iw.write_all(b"A2 CREATE \"RetainedLabel\"\r\n")
        .await
        .unwrap();
    iw.flush().await.unwrap();
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    srv_task.abort();

    assert!(
        line.starts_with("A2 NO") && line.contains("NOPERM"),
        "expected A2 NO [NOPERM] when creating folder on Retained mailbox, got: {line}"
    );
}
