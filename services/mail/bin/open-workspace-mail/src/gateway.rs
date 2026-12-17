//! Gateway callback client (`HttpGatewayClient` calling `/internal/mail-gateway/v1/*`
//! and `LocalStoreGatewayClient` fallback when `WORKSPACE_MAIL_GATEWAY_URL` is unset).

use async_trait::async_trait;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope, MessageCheck,
    MessageDecision,
};
use open_workspace_mail_model::{
    ErrorCode, GatewayAuthRequest, GatewayAuthResponse, GatewayRouteRequest, GatewayRouteResponse,
    MailError,
};
use open_workspace_mail_store::MailStore;
use reqwest::Client;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

#[derive(Clone)]
pub struct HttpGatewayClient {
    base_url: String,
    secret: Option<String>,
    client: Client,
    store: Arc<MailStore>,
}

impl fmt::Debug for HttpGatewayClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpGatewayClient")
            .field("base_url", &self.base_url)
            .field("secret", &self.secret.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

impl HttpGatewayClient {
    pub fn new(
        base_url: String,
        secret: Option<String>,
        store: Arc<MailStore>,
    ) -> Result<Self, MailError> {
        let client = Client::builder()
            .use_rustls_tls()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| {
                MailError::new(
                    ErrorCode::Internal,
                    format!("Failed to initialize gateway HTTP client: {e}"),
                )
            })?;
        Ok(Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            secret,
            client,
            store,
        })
    }

    async fn post_json<Req, Resp>(&self, path: &str, body: &Req) -> Result<Resp, MailError>
    where
        Req: serde::Serialize + Sync,
        Resp: serde::de::DeserializeOwned,
    {
        let url = format!("{}{path}", self.base_url);
        let mut req = self.client.post(&url).json(body);
        if let Some(ref secret) = self.secret {
            req = req.bearer_auth(secret);
        }
        let resp = req.send().await.map_err(|e| {
            let mut err = MailError::new(
                ErrorCode::Unavailable,
                format!("Mail gateway request failed: {e}"),
            );
            err.retryable = Some(true);
            err
        })?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            let code = match status.as_u16() {
                401 => ErrorCode::Unauthenticated,
                403 => ErrorCode::Forbidden,
                404 => ErrorCode::NotFound,
                _ => ErrorCode::Unavailable,
            };
            let mut err = MailError::new(code, format!("Gateway returned {status}: {text}"));
            err.retryable = Some(status.is_server_error());
            return Err(err);
        }
        resp.json::<Resp>().await.map_err(|e| {
            MailError::new(
                ErrorCode::Unavailable,
                format!("Invalid JSON response from mail gateway: {e}"),
            )
        })
    }
}

#[async_trait]
impl GatewayClient for HttpGatewayClient {
    async fn check_message(&self, request: &MessageCheck) -> Result<MessageDecision, MailError> {
        self.post_json("/internal/mail-gateway/v1/message", request)
            .await
    }

    async fn route(&self, req: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        let mut env: GatewayRouteEnvelope = self
            .post_json("/internal/mail-gateway/v1/route", req)
            .await?;
        if env.route.action == "accept" || env.route.action == "quarantine" {
            if let Some(ref ws) = env.route.workspace_id {
                let needs_resolve = match env.route.mailbox_id.as_deref() {
                    Some(id) if !id.trim().is_empty() => {
                        self.store.get_mailbox_by_id(ws, id).await?.is_none()
                    }
                    _ => true,
                };
                if needs_resolve {
                    let addr_hint = env
                        .route
                        .mailbox_id
                        .as_deref()
                        .filter(|s| s.contains('@'))
                        .unwrap_or(&req.address);
                    let resolved = match self.store.resolve_alias(ws, addr_hint).await? {
                        Some(m) => Some(m),
                        None => self.store.get_mailbox_by_address(ws, addr_hint).await?,
                    };
                    if let Some(db_mbx) = resolved {
                        env.route.mailbox_id = Some(db_mbx.id);
                    }
                }
            }
        }
        Ok(env)
    }

    async fn auth(&self, req: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError> {
        let mut env: GatewayAuthEnvelope = self
            .post_json("/internal/mail-gateway/v1/auth", req)
            .await?;
        if env.auth.ok {
            if let Some(ref ws) = env.auth.workspace_id {
                for mbx in &mut env.auth.mailboxes {
                    if self
                        .store
                        .get_mailbox_by_id(ws, &mbx.mailbox_id)
                        .await?
                        .is_none()
                    {
                        let resolved =
                            match self.store.get_mailbox_by_address(ws, &mbx.address).await? {
                                Some(m) => Some(m),
                                None => self.store.resolve_alias(ws, &mbx.address).await?,
                            };
                        if let Some(db_mbx) = resolved {
                            mbx.mailbox_id = db_mbx.id;
                        }
                    }
                }
            }
        }
        Ok(env)
    }

    async fn events_arrived(&self, event: &EventsArrivedRequest) -> Result<(), MailError> {
        let _: serde_json::Value = self
            .post_json("/internal/mail-gateway/v1/events/arrived", event)
            .await?;
        Ok(())
    }
}

/// Standalone fallback gateway client backed directly by `MailStore` when
/// `WORKSPACE_MAIL_GATEWAY_URL` is not configured (e.g. local `--test` mode).
#[derive(Clone)]
pub struct LocalStoreGatewayClient {
    store: Arc<MailStore>,
}

impl LocalStoreGatewayClient {
    pub fn new(store: Arc<MailStore>) -> Self {
        Self { store }
    }
}

#[async_trait]
impl GatewayClient for LocalStoreGatewayClient {
    async fn route(&self, req: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        let addr = req.address.trim().to_ascii_lowercase();
        let Some((_, domain)) = addr.split_once('@') else {
            return Ok(GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "reject".to_string(),
                    smtp_code: Some(550),
                    workspace_id: None,
                    mailbox_id: None,
                    kind: None,
                },
                policy: None,
            });
        };

        let Some(dom) = self.store.get_domain_by_name(domain).await? else {
            return Ok(GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "reject".to_string(),
                    smtp_code: Some(550),
                    workspace_id: None,
                    mailbox_id: None,
                    kind: None,
                },
                policy: None,
            });
        };

        let Some(mbx) = self.store.resolve_alias(&dom.workspace_id, &addr).await? else {
            return Ok(GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "reject".to_string(),
                    smtp_code: Some(550),
                    workspace_id: Some(dom.workspace_id),
                    mailbox_id: None,
                    kind: None,
                },
                policy: None,
            });
        };

        Ok(GatewayRouteEnvelope {
            route: GatewayRouteResponse {
                action: "accept".to_string(),
                smtp_code: Some(250),
                workspace_id: Some(mbx.workspace_id),
                mailbox_id: Some(mbx.id),
                kind: Some(mbx.kind),
            },
            policy: None,
        })
    }

    async fn auth(&self, _req: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError> {
        Ok(GatewayAuthEnvelope {
            auth: GatewayAuthResponse {
                ok: false,
                workspace_id: None,
                user_id: None,
                mailboxes: Vec::new(),
                reason: Some("WORKSPACE_MAIL_GATEWAY_URL is not configured.".to_string()),
            },
            outbound_policy: None,
            security_policy: None,
        })
    }

    async fn events_arrived(&self, _event: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;
    use axum::{Json, Router};
    use open_workspace_mail_model::api::{CreateMailboxRequest, DomainProvisionRequest};
    use open_workspace_mail_model::events::NoopMailEventSink;
    use open_workspace_mail_model::MailboxKind;
    use open_workspace_mail_store::{DbPool, DkimKeySealer, LocalBlobStore};
    use tempfile::tempdir;
    use tokio::net::TcpListener;

    async fn setup_store(dir: &std::path::Path) -> Arc<MailStore> {
        let db_path = dir.join("workspace.sqlite");
        let db = DbPool::connect(&db_path.to_string_lossy()).await.unwrap();
        let DbPool::Sqlite(ref pool) = db else {
            unreachable!()
        };
        sqlx::raw_sql(
            r#"
            CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
            INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail_native_search', 1);
            CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
            INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-1', 'Test WS', 1, 'test');
            CREATE TABLE mail_blobs (blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd', raw_size INTEGER NOT NULL, stored_size INTEGER NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1, unreferenced_at INTEGER, created_at INTEGER NOT NULL);
            CREATE TABLE mail_domains (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, domain TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL, dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL, dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT, outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (domain));
            CREATE TABLE mail_mailboxes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, domain_id TEXT NOT NULL REFERENCES mail_domains (id) ON DELETE CASCADE, address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT, version INTEGER NOT NULL DEFAULT 1, modseq INTEGER NOT NULL DEFAULT 1, quota_bytes INTEGER NOT NULL DEFAULT 10737418240, used_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE UNIQUE INDEX mail_mailboxes_active_addr ON mail_mailboxes (workspace_id, address) WHERE status = 'active';
            CREATE TABLE mail_folders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, name TEXT NOT NULL, role TEXT, parent_id TEXT, uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1, total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name));
            "#,
        )
        .execute(pool)
        .await
        .unwrap();

        let blobs = Arc::new(LocalBlobStore::new(dir.to_path_buf()).unwrap());
        let sealer = Arc::new(DkimKeySealer::ephemeral_test());
        Arc::new(MailStore::new(
            db,
            blobs,
            sealer,
            Arc::new(NoopMailEventSink),
        ))
    }

    #[tokio::test]
    async fn http_gateway_client_resolves_address_mailbox_ids_to_store_uuids() {
        let dir = tempdir().unwrap();
        let store = setup_store(dir.path()).await;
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
                display_name: Some("Alice".to_string()),
                quota_bytes: None,
            })
            .await
            .unwrap();
        store
            .set_alias("ws-1", &alice.id, "ali@openworkspace.test", true)
            .await
            .unwrap();

        // Mock `/internal/mail-gateway/v1/{route,auth}` returning address strings as mailboxId
        // (matching `modules/mail/server/internal-gateway.ts`).
        let app = Router::new()
            .route(
                "/internal/mail-gateway/v1/route",
                post(|| async {
                    Json(serde_json::json!({
                        "action": "accept",
                        "workspaceId": "ws-1",
                        "mailboxId": "alice@openworkspace.test",
                        "kind": "personal"
                    }))
                }),
            )
            .route(
                "/internal/mail-gateway/v1/auth",
                post(|| async {
                    Json(serde_json::json!({
                        "ok": true,
                        "workspaceId": "ws-1",
                        "userId": "user-alice",
                        "mailboxes": [{
                            "mailboxId": "alice@openworkspace.test",
                            "address": "alice@openworkspace.test",
                            "kind": "personal",
                            "canRead": true,
                            "canSendAs": true
                        }]
                    }))
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = HttpGatewayClient::new(
            format!("http://{addr}"),
            Some("gw-secret".to_string()),
            store.clone(),
        )
        .unwrap();

        let route_env = client
            .route(&GatewayRouteRequest {
                address: "ali@openworkspace.test".to_string(),
                sender_ip: "127.0.0.1".to_string(),
                mail_from: "bob@outside.test".to_string(),
            })
            .await
            .unwrap();
        assert_eq!(
            route_env.route.mailbox_id.as_deref(),
            Some(alice.id.as_str())
        );

        let auth_env = client
            .auth(&GatewayAuthRequest {
                protocol: "imap".to_string(),
                username: "alice@openworkspace.test".to_string(),
                credential_type: "password".to_string(),
                secret: "pw".to_string(),
                client_ip: "127.0.0.1".to_string(),
            })
            .await
            .unwrap();
        assert!(auth_env.auth.ok);
        assert_eq!(auth_env.auth.mailboxes.len(), 1);
        assert_eq!(auth_env.auth.mailboxes[0].mailbox_id, alice.id);

        srv.abort();
    }
}
