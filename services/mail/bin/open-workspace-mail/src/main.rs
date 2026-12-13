//! Entry point for `open-workspace-mail`, the native Apache-2.0 Rust mail service (decision 0105).

mod config;
mod gateway;
mod server;

use chrono::Utc;
use clap::Parser;
use config::{CliArgs, RunMode, ServiceConfig};
use gateway::{HttpGatewayClient, LocalStoreGatewayClient};
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as HyperBuilder;
use hyper_util::service::TowerToHyperService;
use open_workspace_mail_cluster::{
    ensure_rustls_provider, generate_ephemeral_test_tls, load_server_tls_config, ClusterBus,
    ClusterBusConfig, ClusterBusEvent,
};
use open_workspace_mail_imap::{
    ImapConfig, ImapServer, MailboxSignal, SubmissionConfig, SubmissionServer, SubmissionSink,
};
use open_workspace_mail_mime::{MimeLimits, DEFAULT_MAX_MESSAGE_BYTES};
use open_workspace_mail_model::events::{LocalMxRateLimiter, MailEventSink, MxRateLimiter};
use open_workspace_mail_model::gateway::GatewayClient;
use open_workspace_mail_model::{ErrorCode, HealthResponse, MailError, REQUIRED_MIGRATION_ID};
use open_workspace_mail_search::{DbSearchBackend, SearchBackend};
use open_workspace_mail_smtp_in::{SmtpInConfig, SmtpInServer};
use open_workspace_mail_smtp_out::{OutboxWorker, OutboxWorkerConfig};
use open_workspace_mail_store::{
    BlobStore, DbPool, DkimKeySealer, LocalBlobStore, MailStore, S3BlobStore, BLOB_GC_GRACE_MS,
};
use server::{build_router, AppState, HybridEventSink, OutboxSubmissionBridge};
use sqlx::Row;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
#[cfg(unix)]
use tokio::net::UnixListener;
use tokio::sync::{broadcast, mpsc, watch};
use tokio_rustls::TlsAcceptor;
use tracing::{error, info, warn};

#[tokio::main]
async fn main() {
    let args = CliArgs::parse();

    if args.check_contract {
        let health = HealthResponse {
            ok: true,
            mode: args.mode.as_str().to_string(),
            db: "sqlite".to_string(),
            storage: "local".to_string(),
            bus: if args.mode == RunMode::Cluster {
                "valkey".to_string()
            } else {
                "memory".to_string()
            },
            schema_version: REQUIRED_MIGRATION_ID,
        };
        println!(
            "{}",
            serde_json::to_string(&health).expect("serialize health contract")
        );
        return;
    }

    init_tracing();

    if let Err(err) = run_service(args).await {
        error!(code = ?err.code, message = %err.message, "open-workspace-mail failed to start");
        eprintln!(
            "open-workspace-mail error ({:?}): {}",
            err.code, err.message
        );
        std::process::exit(1);
    }
}

fn init_tracing() {
    let level = std::env::var("WORKSPACE_LOG_LEVEL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "info".to_string());
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(level));
    let json = std::env::var("WORKSPACE_LOG")
        .ok()
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("json"));
    if json {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .json()
            .try_init();
    } else {
        let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();
    }
}

async fn run_service(args: CliArgs) -> Result<(), MailError> {
    ensure_rustls_provider();
    let cfg = ServiceConfig::from_cli_and_env(&args)?;

    // 1. Connect to SQLite / PostgreSQL and verify Open Workspace migrations (>= 845).
    if !cfg.is_postgres {
        std::fs::create_dir_all(&cfg.data_dir).map_err(|e| {
            MailError::new(
                ErrorCode::Internal,
                format!("Failed to create WORKSPACE_DATA directory: {e}"),
            )
        })?;
    }
    let db = DbPool::connect(&cfg.db_url).await?;
    let schema_version = db.verify_migrations().await?;
    info!(
        mode = cfg.mode.as_str(),
        test_mode = cfg.test_mode,
        schema_version,
        "Database migrations verified"
    );

    // 2. Initialize BlobStore (Local directory or S3).
    let blobs: Arc<dyn BlobStore> = match cfg.s3 {
        Some(ref s3_cfg) => Arc::new(S3BlobStore::new(s3_cfg.clone())?),
        None => Arc::new(LocalBlobStore::new(cfg.data_dir.clone())?),
    };

    // 3. Initialize DKIM AES-256-GCM key sealer.
    let key_file = cfg.data_dir.join("secret.key");
    let sealer = Arc::new(DkimKeySealer::load(
        cfg.secret_key_b64.as_deref(),
        Some(&key_file),
        cfg.test_mode,
    )?);

    // 4. Signal channels for IMAP IDLE, SSE /events, and OutboxWorker wakeups.
    let (signal_tx, _) = broadcast::channel::<MailboxSignal>(2048);
    let (wake_tx, wake_rx) = mpsc::channel::<()>(256);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    // 5. Optional Valkey cluster bus + MxRateLimiter.
    let cluster_bus = if let Some(ref urls) = cfg.bus_urls {
        let mut bus_cfg = ClusterBusConfig::from_urls(urls.clone());
        bus_cfg.namespace = cfg.bus_namespace.clone();
        bus_cfg.ca_cert_path = cfg.cluster_ca.clone();
        bus_cfg.client_cert_path = cfg.tls_cert.clone();
        bus_cfg.client_key_path = cfg.tls_key.clone();
        let bus = ClusterBus::connect(bus_cfg).await?;
        bus.attach_queue_wake(wake_tx.clone());
        Some(bus)
    } else {
        None
    };

    let event_sink: Arc<dyn MailEventSink> = Arc::new(HybridEventSink::new(
        signal_tx.clone(),
        wake_tx.clone(),
        cluster_bus.clone(),
    ));
    let rate_limiter: Arc<dyn MxRateLimiter> = match cluster_bus {
        Some(ref bus) => Arc::new(bus.clone()),
        None => Arc::new(LocalMxRateLimiter::new()),
    };

    // 6. Initialize MailStore and SearchBackend.
    let store = Arc::new(MailStore::new(
        db.clone(),
        blobs,
        sealer.clone(),
        event_sink.clone(),
    ));
    let search: Arc<dyn SearchBackend> = Arc::new(DbSearchBackend::new(store.clone()));

    // 7. Bridge ClusterBus incoming pub/sub events to signal_tx and sync active mailbox subscriptions.
    let mut bg_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    if let Some(ref bus) = cluster_bus {
        let mut bus_rx = bus.subscribe_events();
        let sig_tx = signal_tx.clone();
        let mut sd = shutdown_rx.clone();
        bg_handles.push(tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = sd.changed() => {
                        if *sd.borrow() { break; }
                    }
                    ev = bus_rx.recv() => {
                        match ev {
                            Ok(ClusterBusEvent::Arrived { event, .. }) => {
                                let _ = sig_tx.send(MailboxSignal::Arrived {
                                    mailbox_id: event.mailbox_id,
                                    modseq: event.modseq,
                                });
                            }
                            Ok(ClusterBusEvent::Modseq { mailbox_id, event }) => {
                                let _ = sig_tx.send(MailboxSignal::Modseq {
                                    mailbox_id,
                                    folder_ids: event.folder_ids,
                                    modseq: event.modseq,
                                });
                            }
                            Ok(ClusterBusEvent::AuthRevoked { workspace_id, event }) => {
                                let _ = sig_tx.send(MailboxSignal::AuthRevoked {
                                    workspace_id,
                                    event,
                                });
                            }
                            Ok(ClusterBusEvent::QueueWake(_)) => {}
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        }));

        // Periodically sync active mailboxes and workspaces so IMAP IDLE on any cluster node wakes up.
        let bus_c = bus.clone();
        let db_c = db.clone();
        let mut sd_sync = shutdown_rx.clone();
        bg_handles.push(tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(5));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                sync_cluster_subscriptions(&db_c, &bus_c).await;
                tokio::select! {
                    _ = sd_sync.changed() => {
                        if *sd_sync.borrow() { break; }
                    }
                    _ = ticker.tick() => {}
                }
            }
        }));
    }

    // 8. Gateway client (HTTP callbacks to API or local MailStore fallback in standalone test).
    let gateway: Arc<dyn GatewayClient> = match cfg.gateway_url {
        Some(ref url) => Arc::new(HttpGatewayClient::new(
            url.clone(),
            cfg.internal_secret.clone(),
            store.clone(),
        )?),
        None => Arc::new(LocalStoreGatewayClient::new(store.clone())),
    };

    // 9. OutboxWorker + SubmissionSink bridge.
    let outbox_cfg = OutboxWorkerConfig {
        worker_id: format!("mail-{}", uuid::Uuid::new_v4()),
        ehlo_domain: cfg.ehlo_domain.clone(),
        test_peer_addr: cfg.test_peer_addr,
        allow_loopback_in_test: cfg.test_mode,
        test_mode: cfg.test_mode,
        sealer: Some(sealer),
        ..OutboxWorkerConfig::default()
    };
    let outbox = Arc::new(OutboxWorker::new(
        store.clone(),
        Arc::new(MimeLimits::default()),
        event_sink.clone(),
        rate_limiter,
        outbox_cfg,
    ));
    let outbox_run = outbox.clone();
    let sd_outbox = shutdown_rx.clone();
    bg_handles.push(tokio::spawn(async move {
        outbox_run.run(sd_outbox, wake_rx).await;
    }));

    // 10. Hourly 24-hour grace-period blob GC sweep loop.
    let gc_store = store.clone();
    let mut sd_gc = shutdown_rx.clone();
    bg_handles.push(tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(3600));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticker.tick().await; // skip immediate first tick at t=0
        loop {
            tokio::select! {
                _ = sd_gc.changed() => {
                    if *sd_gc.borrow() { break; }
                }
                _ = ticker.tick() => {
                    let now_ms = Utc::now().timestamp_millis();
                    match gc_store.gc_sweep_unreferenced(now_ms, BLOB_GC_GRACE_MS).await {
                        Ok(removed) if removed > 0 => {
                            info!(removed, "Blob GC sweep deleted unreferenced blobs");
                        }
                        Ok(_) => {}
                        Err(e) => warn!(error = %e, "Blob GC sweep error"),
                    }
                }
            }
        }
    }));

    // 11. Resolve TLS config for SMTP / Submission / IMAP protocol listeners.
    let protocol_tls: Option<Arc<rustls::ServerConfig>> =
        match (cfg.tls_cert.as_ref(), cfg.tls_key.as_ref()) {
            (Some(cert), Some(key)) => Some(load_server_tls_config(cert, key, None)?),
            _ if cfg.test_mode => Some(generate_ephemeral_test_tls()?),
            _ => None,
        };

    // 12. Start Inbound SMTP server (:25) if configured.
    let smtp_in = Arc::new(SmtpInServer::new(
        store.clone(),
        search.clone(),
        gateway.clone(),
        event_sink.clone(),
        SmtpInConfig {
            bind: cfg
                .smtp_bind
                .unwrap_or_else(|| "127.0.0.1:0".parse().unwrap()),
            ehlo_domain: cfg.ehlo_domain.clone(),
            tls: protocol_tls.clone(),
            proxy_protocol: cfg.proxy_protocol,
            rspamd_url: cfg.rspamd_url.clone(),
            rspamd_fail_mode: cfg.rspamd_fail_mode,
            clamav_addr: cfg.clamav_addr,
            ..SmtpInConfig::default()
        },
    ));
    if let Some(bind_addr) = cfg.smtp_bind {
        let listener = TcpListener::bind(bind_addr).await.map_err(|e| {
            MailError::new(
                ErrorCode::Unavailable,
                format!("Failed binding SMTP-in listener {bind_addr}: {e}"),
            )
        })?;
        info!(bind = %bind_addr, "Inbound SMTP listener active");
        let srv = smtp_in.clone();
        let sd = shutdown_rx.clone();
        bg_handles.push(tokio::spawn(async move {
            if let Err(e) = srv.serve(listener, sd).await {
                error!(error = %e, "Inbound SMTP server stopped with error");
            }
        }));
    }

    // 13. Start Submission server (:587 / :465) if configured.
    if cfg.submission_starttls_bind.is_some() || cfg.submission_tls_bind.is_some() {
        let tls = protocol_tls.clone().ok_or_else(|| {
            MailError::new(
                ErrorCode::NotConfigured,
                "WORKSPACE_MAIL_TLS_CERT and WORKSPACE_MAIL_TLS_KEY are required for Submission listener.",
            )
        })?;
        let sink: Arc<dyn SubmissionSink> =
            Arc::new(OutboxSubmissionBridge::new(outbox.clone(), wake_tx.clone()));
        let sub_srv = SubmissionServer::new(
            SubmissionConfig {
                starttls_bind: cfg.submission_starttls_bind,
                tls_bind: cfg.submission_tls_bind,
                tls,
                ehlo_domain: cfg.ehlo_domain.clone(),
                max_message_bytes: DEFAULT_MAX_MESSAGE_BYTES,
                reauth_interval: Duration::from_secs(300),
                allow_plain_over_loopback_in_test: false,
            },
            gateway.clone(),
            sink,
            signal_tx.clone(),
        );
        let sd = shutdown_rx.clone();
        bg_handles.push(tokio::spawn(async move {
            if let Err(e) = sub_srv.serve(sd).await {
                error!(error = %e, "Submission server stopped with error");
            }
        }));
    }

    // 14. Start IMAP4rev1 server (:993) if configured.
    if cfg.imap_tls_bind.is_some() || cfg.imap_starttls_bind.is_some() {
        let tls = protocol_tls.clone().ok_or_else(|| {
            MailError::new(
                ErrorCode::NotConfigured,
                "WORKSPACE_MAIL_TLS_CERT and WORKSPACE_MAIL_TLS_KEY are required for IMAP listener.",
            )
        })?;
        let imap_srv = ImapServer::new(
            ImapConfig {
                tls_bind: cfg.imap_tls_bind,
                starttls_bind: cfg.imap_starttls_bind,
                tls,
                max_idle_connections_per_mailbox: 32,
                max_message_bytes: DEFAULT_MAX_MESSAGE_BYTES,
                idle_poll_interval: Duration::from_secs(30),
                reauth_interval: Duration::from_secs(300),
                allow_plain_over_loopback_in_test: false,
            },
            store.clone(),
            gateway.clone(),
            signal_tx.clone(),
        );
        let sd = shutdown_rx.clone();
        bg_handles.push(tokio::spawn(async move {
            if let Err(e) = imap_srv.serve(sd).await {
                error!(error = %e, "IMAP server stopped with error");
            }
        }));
    }

    // 15. Build Axum internal API router and bind UDS / HTTP / HTTPS-mTLS endpoint.
    let app_state = Arc::new(AppState {
        mode: cfg.mode.as_str().to_string(),
        db_kind: if cfg.is_postgres {
            "postgres".to_string()
        } else {
            "sqlite".to_string()
        },
        storage_kind: if cfg.s3.is_some() {
            "s3".to_string()
        } else {
            "local".to_string()
        },
        internal_secret: cfg.internal_secret.clone(),
        store,
        search,
        outbox,
        smtp_in,
        cluster: cluster_bus.clone(),
        signal_tx,
        shutdown: shutdown_rx.clone(),
        wake_tx,
        mime_limits: MimeLimits::default(),
    });
    let router = build_router(app_state);

    let shutdown_signal_task = {
        let tx = shutdown_tx.clone();
        tokio::spawn(async move {
            wait_for_shutdown_signal().await;
            info!("Shutdown signal received; draining open-workspace-mail");
            let _ = tx.send(true);
        })
    };

    serve_internal_endpoint(&cfg, router, shutdown_rx.clone()).await?;

    let _ = shutdown_tx.send(true);
    shutdown_signal_task.abort();
    if let Some(ref bus) = cluster_bus {
        bus.shutdown();
    }

    // Bounded graceful drain for worker & protocol tasks.
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        for h in bg_handles {
            let _ = h.await;
        }
    })
    .await;

    Ok(())
}

async fn sync_cluster_subscriptions(db: &DbPool, bus: &ClusterBus) {
    let mailboxes: Vec<(String, String)> = match db {
        DbPool::Sqlite(pool) => {
            sqlx::query("SELECT id, workspace_id FROM mail_mailboxes WHERE status = 'active'")
                .fetch_all(pool)
                .await
                .unwrap_or_default()
                .into_iter()
                .map(|r| (r.get::<String, _>("id"), r.get::<String, _>("workspace_id")))
                .collect()
        }
        DbPool::Postgres(pool) => {
            sqlx::query("SELECT id, workspace_id FROM mail_mailboxes WHERE status = 'active'")
                .fetch_all(pool)
                .await
                .unwrap_or_default()
                .into_iter()
                .map(|r| (r.get::<String, _>("id"), r.get::<String, _>("workspace_id")))
                .collect()
        }
    };

    for (mbx_id, ws_id) in mailboxes {
        bus.subscribe_mailbox(&mbx_id);
        bus.subscribe_workspace(&ws_id);
    }
}

async fn serve_internal_endpoint(
    cfg: &ServiceConfig,
    router: axum::Router,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<(), MailError> {
    if let Some(sock_str) = cfg.endpoint.strip_prefix("unix://") {
        #[cfg(not(unix))]
        {
            let _ = (sock_str, router, &mut shutdown_rx);
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "unix:// WORKSPACE_MAIL_ENDPOINT is only supported on Unix platforms; use http://127.0.0.1:<port> or https:// on Windows.",
            ));
        }
        #[cfg(unix)]
        {
            let sock_path = PathBuf::from(sock_str);
            if let Some(parent) = sock_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    MailError::new(
                        ErrorCode::Internal,
                        format!("Failed creating UDS parent directory: {e}"),
                    )
                })?;
            }
            if sock_path.exists() {
                let _ = std::fs::remove_file(&sock_path);
            }
            let listener = UnixListener::bind(&sock_path).map_err(|e| {
                MailError::new(
                    ErrorCode::Unavailable,
                    format!("Failed binding UDS {}: {e}", sock_path.display()),
                )
            })?;
            {
                use std::os::unix::fs::PermissionsExt;
                let _ =
                    std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600));
            }
            info!(endpoint = %cfg.endpoint, "Internal API listening on Unix domain socket");
            let res = axum::serve(listener, router)
                .with_graceful_shutdown(async move {
                    while !*shutdown_rx.borrow() {
                        if shutdown_rx.changed().await.is_err() {
                            break;
                        }
                    }
                })
                .await
                .map_err(|e| MailError::new(ErrorCode::Internal, format!("UDS server error: {e}")));
            let _ = std::fs::remove_file(&sock_path);
            return res;
        }
    }

    if let Some(rest) = cfg.endpoint.strip_prefix("https://") {
        let addr_part = rest.split('/').next().unwrap_or(rest).trim();
        let tls_cfg = match (cfg.tls_cert.as_ref(), cfg.tls_key.as_ref()) {
            (Some(cert), Some(key)) => {
                load_server_tls_config(cert, key, cfg.cluster_ca.as_deref())?
            }
            _ if cfg.test_mode => generate_ephemeral_test_tls()?,
            _ => {
                return Err(MailError::new(
                    ErrorCode::NotConfigured,
                    "https:// WORKSPACE_MAIL_ENDPOINT requires WORKSPACE_MAIL_TLS_CERT and WORKSPACE_MAIL_TLS_KEY.",
                ));
            }
        };
        let listener = TcpListener::bind(addr_part).await.map_err(|e| {
            MailError::new(
                ErrorCode::Unavailable,
                format!("Failed binding HTTPS internal endpoint {addr_part}: {e}"),
            )
        })?;
        let acceptor = TlsAcceptor::from(tls_cfg);
        info!(endpoint = %cfg.endpoint, "Internal API listening on HTTPS/mTLS");
        let mut conns = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() { break; }
                }
                Some(_) = conns.join_next(), if !conns.is_empty() => {}
                accept_res = listener.accept() => {
                    let Ok((tcp, _peer)) = accept_res else { continue; };
                    let acc = acceptor.clone();
                    let app = router.clone();
                    let mut conn_sd = shutdown_rx.clone();
                    conns.spawn(async move {
                        if *conn_sd.borrow() {
                            return;
                        }
                        let tls = tokio::select! {
                            res = acc.accept(tcp) => match res {
                                Ok(t) => t,
                                Err(_) => return,
                            },
                            _ = conn_sd.changed() => {
                                return;
                            }
                        };
                        let io = TokioIo::new(tls);
                        let svc = TowerToHyperService::new(app);
                        let builder = HyperBuilder::new(TokioExecutor::new());
                        let mut conn = std::pin::pin!(builder.serve_connection(io, svc));
                        let mut graceful_sent = false;
                        if *conn_sd.borrow() {
                            conn.as_mut().graceful_shutdown();
                            graceful_sent = true;
                        }
                        loop {
                            tokio::select! {
                                res = conn.as_mut() => {
                                    let _ = res;
                                    break;
                                }
                                _ = conn_sd.changed(), if !graceful_sent => {
                                    if *conn_sd.borrow() {
                                        conn.as_mut().graceful_shutdown();
                                        graceful_sent = true;
                                    }
                                }
                            }
                        }
                    });
                }
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(10), async {
            while conns.join_next().await.is_some() {}
        })
        .await;
        return Ok(());
    }

    let addr_part = cfg
        .endpoint
        .strip_prefix("http://")
        .unwrap_or(&cfg.endpoint);
    let addr_only = addr_part.split('/').next().unwrap_or(addr_part).trim();
    let listener = TcpListener::bind(addr_only).await.map_err(|e| {
        MailError::new(
            ErrorCode::Unavailable,
            format!("Failed binding HTTP internal endpoint {addr_only}: {e}"),
        )
    })?;
    info!(endpoint = %cfg.endpoint, "Internal API listening on HTTP");
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            while !*shutdown_rx.borrow() {
                if shutdown_rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("HTTP server error: {e}")))
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).expect("register SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
