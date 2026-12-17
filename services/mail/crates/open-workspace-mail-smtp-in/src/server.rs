//! `SmtpInConfig`, `SmtpInServer`, `serve`, and reusable `ingest_inbound_bytes` pipeline.

use crate::dns::{DmarcPolicyAction, DnsResolver, HickoryDnsResolver};
use crate::protocol::{handle_connection, IpConnectionTracker};
use crate::security::{
    check_rspamd, contains_eicar_bytes, evaluate_builtin_spam, evaluate_org_rules,
    extract_raw_top_headers, is_dangerous_executable_filename, matches_blocked_sender,
    scan_clamav_instream, ClamAvVerdict, RspamdFailMode,
};
use crate::{DEFAULT_MAX_MESSAGE_BYTES, MAX_RECIPIENTS_PER_TRANSACTION};
use chrono::Utc;
use open_workspace_mail_mime::{parse_dsn, parse_rfc5322, MimeLimits};
use open_workspace_mail_model::api::{CreateFolderRequest, InboundReceiveResponse};
use open_workspace_mail_model::bus::{ArrivedEvent, ModseqEvent};
use open_workspace_mail_model::events::MailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayClient, GatewayRouteEnvelope, GatewayRoutePolicy,
};
use open_workspace_mail_model::{
    DeliveryStatus, EmailAddress, ErrorCode, FolderRole, GatewayRouteRequest, MailError,
};
use open_workspace_mail_search::{SearchBackend, SearchIndexDoc};
use open_workspace_mail_store::{IngestMessageInput, MailStore, RecordDeliveryEventInput};
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinSet;

#[derive(Clone)]
pub struct SmtpInConfig {
    pub bind: SocketAddr,
    pub ehlo_domain: String,
    pub tls: Option<Arc<rustls::ServerConfig>>,
    pub proxy_protocol: bool,
    pub rspamd_url: Option<String>,
    pub rspamd_fail_mode: RspamdFailMode,
    pub clamav_addr: Option<SocketAddr>,
    pub dnsbl_zones: Vec<String>,
    pub max_message_bytes: usize,
    pub max_recipients: usize,
    pub max_unauth_errors: u32,
    pub connection_idle_timeout: Duration,
    pub command_timeout: Duration,
}

impl fmt::Debug for SmtpInConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SmtpInConfig")
            .field("bind", &self.bind)
            .field("ehlo_domain", &self.ehlo_domain)
            .field("tls", &self.tls.as_ref().map(|_| "[TLS]"))
            .field("proxy_protocol", &self.proxy_protocol)
            .field("rspamd_url", &self.rspamd_url)
            .field("rspamd_fail_mode", &self.rspamd_fail_mode)
            .field("clamav_addr", &self.clamav_addr)
            .field("dnsbl_zones", &self.dnsbl_zones)
            .field("max_message_bytes", &self.max_message_bytes)
            .field("max_recipients", &self.max_recipients)
            .field("max_unauth_errors", &self.max_unauth_errors)
            .field("connection_idle_timeout", &self.connection_idle_timeout)
            .field("command_timeout", &self.command_timeout)
            .finish()
    }
}

impl Default for SmtpInConfig {
    fn default() -> Self {
        Self {
            bind: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 25)),
            ehlo_domain: "mail.openworkspace.local".to_string(),
            tls: None,
            proxy_protocol: false,
            rspamd_url: None,
            rspamd_fail_mode: RspamdFailMode::Open,
            clamav_addr: None,
            dnsbl_zones: Vec::new(),
            max_message_bytes: DEFAULT_MAX_MESSAGE_BYTES,
            max_recipients: MAX_RECIPIENTS_PER_TRANSACTION,
            max_unauth_errors: 5,
            connection_idle_timeout: Duration::from_secs(60),
            command_timeout: Duration::from_secs(30),
        }
    }
}

#[derive(Debug, Clone)]
pub struct InboundIngestInput {
    pub workspace_id: Option<String>,
    pub address: String,
    pub raw_bytes: Vec<u8>,
    pub sender_ip: Option<IpAddr>,
    pub helo_domain: Option<String>,
    pub mail_from: Option<String>,
    pub pre_resolved_route: Option<GatewayRouteEnvelope>,
    pub skip_auth_checks: bool,
}

#[derive(Debug, Clone)]
pub struct InboundIngestDetailed {
    pub accepted: bool,
    pub tempfail: bool,
    pub smtp_code: u16,
    pub enhanced_code: String,
    pub status: String,
    pub message_id: Option<String>,
    pub folder: Option<String>,
    pub reason: Option<String>,
}

pub struct SmtpInServer {
    store: Arc<MailStore>,
    search: Arc<dyn SearchBackend>,
    gateway: Arc<dyn GatewayClient>,
    events: Arc<dyn MailEventSink>,
    config: SmtpInConfig,
    dns: Arc<dyn DnsResolver>,
    http: reqwest::Client,
    ip_tracker: Arc<IpConnectionTracker>,
}

impl SmtpInServer {
    pub fn new(
        store: Arc<MailStore>,
        search: Arc<dyn SearchBackend>,
        gateway: Arc<dyn GatewayClient>,
        events: Arc<dyn MailEventSink>,
        config: SmtpInConfig,
    ) -> Self {
        let dns: Arc<dyn DnsResolver> = Arc::new(
            HickoryDnsResolver::from_system_or_default()
                .expect("hickory DNS resolver initialization"),
        );
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            store,
            search,
            gateway,
            events,
            config,
            dns,
            http,
            ip_tracker: Arc::new(IpConnectionTracker::new()),
        }
    }

    /// Overrides the DNS resolver (for deterministic offline SPF/DKIM/DMARC/DNSBL tests).
    pub fn with_dns_resolver(mut self, dns: Arc<dyn DnsResolver>) -> Self {
        self.dns = dns;
        self
    }

    pub fn config(&self) -> &SmtpInConfig {
        &self.config
    }

    pub fn gateway(&self) -> &Arc<dyn GatewayClient> {
        &self.gateway
    }

    pub fn ip_tracker(&self) -> &Arc<IpConnectionTracker> {
        &self.ip_tracker
    }

    pub async fn serve(
        self: Arc<Self>,
        listener: TcpListener,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<(), MailError> {
        let mut tasks = JoinSet::new();
        loop {
            if *shutdown.borrow() {
                break;
            }
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    match accept_res {
                        Ok((tcp, peer_addr)) => {
                            let srv = Arc::clone(&self);
                            tasks.spawn(async move {
                                handle_connection(srv, tcp, peer_addr.ip()).await;
                            });
                        }
                        Err(err) => {
                            tracing::warn!(error = %err, "Inbound SMTP accept error");
                        }
                    }
                }
                Some(_) = tasks.join_next(), if !tasks.is_empty() => {}
            }
        }

        // Brief graceful drain for active SMTP transactions on shutdown.
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            while tasks.join_next().await.is_some() {}
        })
        .await;
        tasks.abort_all();
        Ok(())
    }

    /// Reusable inbound ingestion pipeline for both SMTP `DATA` and `POST /internal/v1/inbound/receive`.
    pub async fn ingest_inbound_bytes(
        &self,
        input: InboundIngestInput,
    ) -> Result<InboundReceiveResponse, MailError> {
        let res = self.ingest_inbound_detailed(input).await;
        if res.tempfail {
            return Err(MailError::new(
                ErrorCode::Unavailable,
                res.reason
                    .unwrap_or_else(|| "Temporary inbound processing failure.".to_string()),
            ));
        }
        Ok(InboundReceiveResponse {
            status: res.status,
            message_id: res.message_id,
            folder: res.folder,
            reason: res.reason,
        })
    }

    pub(crate) async fn ingest_inbound_detailed(
        &self,
        input: InboundIngestInput,
    ) -> InboundIngestDetailed {
        self.ingest_recipient(input, false).await
    }

    async fn ingest_recipient(
        &self,
        input: InboundIngestInput,
        list_delivery: bool,
    ) -> InboundIngestDetailed {
        if input.raw_bytes.len() > self.config.max_message_bytes {
            return rejected(
                552,
                "5.3.4",
                format!(
                    "Message size {} exceeds limit of {} bytes.",
                    input.raw_bytes.len(),
                    self.config.max_message_bytes
                ),
            );
        }

        let target_addr = input.address.trim().to_ascii_lowercase();
        if target_addr.is_empty() || !target_addr.contains('@') {
            return rejected(553, "5.1.3", "Invalid recipient address.".to_string());
        }

        let route_env = if let Some(r) = input.pre_resolved_route {
            r
        } else {
            let sender_ip_str = input
                .sender_ip
                .map(|ip| ip.to_string())
                .unwrap_or_else(|| "127.0.0.1".to_string());
            match self
                .gateway
                .route(&GatewayRouteRequest {
                    address: target_addr.clone(),
                    sender_ip: sender_ip_str,
                    mail_from: input.mail_from.clone().unwrap_or_default(),
                })
                .await
            {
                Ok(env) => env,
                Err(e) => {
                    return tempfail(
                        451,
                        "4.3.0",
                        format!("Gateway routing failed: {}", e.message),
                    );
                }
            }
        };

        match route_env.route.action.as_str() {
            "accept" | "quarantine" => {}
            "tempfail" => {
                return tempfail(
                    route_env.route.smtp_code.unwrap_or(451),
                    "4.3.0",
                    "Temporary routing failure.".to_string(),
                );
            }
            _ => {
                return rejected(
                    route_env.route.smtp_code.unwrap_or(550),
                    "5.7.1",
                    "Relay access denied or recipient rejected.".to_string(),
                );
            }
        }

        let Some(workspace_id) = route_env
            .route
            .workspace_id
            .clone()
            .or(input.workspace_id.clone())
            .filter(|w| !w.trim().is_empty())
        else {
            return rejected(
                550,
                "5.7.1",
                "Workspace could not be resolved for recipient.".to_string(),
            );
        };

        let policy = route_env.policy.clone().unwrap_or(GatewayRoutePolicy {
            spam_filter_enabled: false,
            spam_threshold: None,
            spam_action: None,
            virus_scan_enabled: true,
            block_executable_attachments: true,
            max_inbound_bytes: None,
            max_outbound_attachment_bytes: None,
            legal_signature: None,
            blocked_senders: Vec::new(),
            org_rules: Vec::new(),
        });

        if let Some(max_org) = policy.max_inbound_bytes {
            if (input.raw_bytes.len() as u64) > max_org {
                return rejected(
                    552,
                    "5.3.4",
                    format!(
                        "Message size {} exceeds organization inbound limit of {} bytes.",
                        input.raw_bytes.len(),
                        max_org
                    ),
                );
            }
        }

        // Parse MIME and enforce MIME-bomb bounds (depth <= 16, parts <= 500, decoded <= 16 MiB).
        let limits = MimeLimits {
            max_message_bytes: self.config.max_message_bytes,
            ..MimeLimits::default()
        };
        let parsed = match parse_rfc5322(&input.raw_bytes, &limits) {
            Ok(p) => p,
            Err(e) => {
                return rejected(552, "5.6.0", e.message);
            }
        };

        // Malware & executable attachment checks (EICAR + blocked extensions + ClamAV).
        for att in &parsed.attachments {
            if policy.block_executable_attachments
                && is_dangerous_executable_filename(&att.filename)
            {
                return rejected(
                    550,
                    "5.7.1",
                    format!(
                        "Attachment '{}' has a blocked executable extension.",
                        att.filename
                    ),
                );
            }
            if policy.virus_scan_enabled && contains_eicar_bytes(&att.bytes) {
                return rejected(
                    550,
                    "5.7.1",
                    format!("Infected attachment '{}' blocked (EICAR).", att.filename),
                );
            }
        }
        if policy.virus_scan_enabled
            && (contains_eicar_bytes(&input.raw_bytes)
                || contains_eicar_bytes(parsed.body_text.as_bytes())
                || parsed
                    .body_html
                    .as_deref()
                    .is_some_and(|h| contains_eicar_bytes(h.as_bytes())))
        {
            return rejected(
                550,
                "5.7.1",
                "Infected mail content detected (EICAR malware signature).".to_string(),
            );
        }

        if let Some(clam_addr) = self.config.clamav_addr {
            if policy.virus_scan_enabled {
                match scan_clamav_instream(clam_addr, &input.raw_bytes, Duration::from_secs(10))
                    .await
                {
                    Ok(ClamAvVerdict::Clean) => {}
                    Ok(ClamAvVerdict::Infected(sig)) => {
                        return rejected(
                            550,
                            "5.7.1",
                            format!("Malware detected by ClamAV: {sig}"),
                        );
                    }
                    Err(e) => {
                        return tempfail(
                            451,
                            "4.7.1",
                            format!("Antivirus scanner unavailable: {}", e.message),
                        );
                    }
                }
            }
        }

        // DNSBL check when peer IP is known.
        if !input.skip_auth_checks {
            if let Some(peer_ip) = input.sender_ip {
                if !self.config.dnsbl_zones.is_empty() {
                    if let Ok(Some(listed_zone)) = self
                        .dns
                        .check_dnsbl(peer_ip, &self.config.dnsbl_zones)
                        .await
                    {
                        return rejected(
                            550,
                            "5.7.1",
                            format!("Client IP {peer_ip} is listed in DNSBL {listed_zone}."),
                        );
                    }
                }
            }
        }

        let envelope_from = input
            .mail_from
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| parsed.from.first().map(|a| a.email.as_str()))
            .unwrap_or("");
        let header_from = parsed
            .from
            .first()
            .map(|a| a.email.as_str())
            .unwrap_or(envelope_from);

        // SPF / DKIM / DMARC / ARC verification (`mail-auth`) + Authentication-Results header.
        let mut dmarc_quarantine = false;
        let mut authentication_failed = false;
        let mut verified_sender = false;
        let auth_header = if !input.skip_auth_checks {
            if let Some(peer_ip) = input.sender_ip {
                let helo = input
                    .helo_domain
                    .as_deref()
                    .unwrap_or(&self.config.ehlo_domain);
                let summary = self
                    .dns
                    .verify_message_auth(
                        &input.raw_bytes,
                        peer_ip,
                        helo,
                        &self.config.ehlo_domain,
                        input.mail_from.as_deref().unwrap_or(envelope_from),
                    )
                    .await;
                authentication_failed = summary.dmarc_fail;
                // The control plane also compares the envelope and author.
                verified_sender =
                    summary.spf_pass || summary.auth_results_header.contains("dmarc=pass");
                if summary.dmarc_fail {
                    match summary.dmarc_policy {
                        DmarcPolicyAction::Reject => {
                            return rejected(
                                550,
                                "5.7.1",
                                "Message rejected by DMARC p=reject policy.".to_string(),
                            );
                        }
                        DmarcPolicyAction::Quarantine => {
                            dmarc_quarantine = true;
                        }
                        DmarcPolicyAction::None => {}
                    }
                }
                Some(summary.auth_results_header)
            } else {
                None
            }
        } else {
            None
        };

        let raw_headers = extract_raw_top_headers(&input.raw_bytes);

        // Spam evaluation: builtin heuristics + optional Rspamd `/checkv2`.
        let (builtin_spam, _, _) = evaluate_builtin_spam(
            &parsed.subject,
            &parsed.body_text,
            parsed.body_html.as_deref(),
            &raw_headers,
            &policy,
        );
        let mut rspamd_is_spam = false;
        if let Some(ref rspamd_url) = self.config.rspamd_url {
            let sender_ip_str = input.sender_ip.map(|ip| ip.to_string());
            let rcpt_list = vec![target_addr.clone()];
            match check_rspamd(
                &self.http,
                rspamd_url,
                &input.raw_bytes,
                sender_ip_str.as_deref(),
                Some(envelope_from),
                &rcpt_list,
                self.config.rspamd_fail_mode,
            )
            .await
            {
                Ok(Some(verdict)) => {
                    if verdict.reject {
                        return rejected(
                            550,
                            "5.7.1",
                            format!("Message rejected by Rspamd (score {:.2}).", verdict.score),
                        );
                    }
                    rspamd_is_spam = verdict.is_spam;
                }
                Ok(None) => {}
                Err(e) => {
                    return tempfail(451, "4.7.1", e.message);
                }
            }
        }

        let is_spam = builtin_spam || rspamd_is_spam;
        if is_spam && policy.spam_action.as_deref() == Some("reject") {
            return rejected(
                550,
                "5.7.1",
                "Inbound message rejected as spam.".to_string(),
            );
        }

        // Organization filtering rules.
        let att_names: Vec<String> = parsed
            .attachments
            .iter()
            .map(|a| a.filename.clone())
            .collect();
        let mut rule_to: Vec<String> = parsed.to.iter().map(|a| a.email.clone()).collect();
        if !rule_to.iter().any(|r| r.eq_ignore_ascii_case(&target_addr)) {
            rule_to.push(target_addr.clone());
        }
        let rule_outcome = evaluate_org_rules(
            &policy.org_rules,
            header_from,
            &rule_to,
            &parsed.subject,
            &raw_headers,
            &att_names,
        );
        if let Some(reason) = rule_outcome.reject_reason {
            return rejected(550, "5.7.1", reason);
        }

        // Personal blocked senders.
        let is_blocked_sender = matches_blocked_sender(envelope_from, &policy.blocked_senders)
            || matches_blocked_sender(header_from, &policy.blocked_senders);

        // Determine target folder & status.
        let (target_role, status_label) = if is_blocked_sender {
            (FolderRole::Trash, "blocked".to_string())
        } else if route_env.route.action == "quarantine"
            || rule_outcome.quarantine
            || dmarc_quarantine
            || (is_spam && policy.spam_action.as_deref() == Some("quarantine"))
        {
            (FolderRole::Spam, "quarantined".to_string())
        } else if is_spam {
            (FolderRole::Spam, "spam".to_string())
        } else {
            (FolderRole::Inbox, "accepted".to_string())
        };

        let now_ms = Utc::now().timestamp_millis();

        // External DSN bounce correlation (`Original-Envelope-Id`).
        if let Err(e) = self.correlate_dsn_bounce(&input.raw_bytes, now_ms).await {
            tracing::warn!(error = %e, "DSN bounce correlation failed");
        }

        // Never trust a group or a thread named by an inbound header. Only the
        // workspace may expand it, after the message has passed content checks.
        if !list_delivery && input.sender_ip.is_some() {
            let check = open_workspace_mail_model::gateway::MessageCheck {
                workspace: workspace_id.clone(),
                address: target_addr.clone(),
                sender: input.mail_from.clone().unwrap_or_default(),
                author: header_from.to_owned(),
                message_id: parsed.message_id.clone(),
                message_digest: Some(open_workspace_mail_store::repo::messages::message_digest(
                    &input.raw_bytes,
                )),
                in_reply_to: parsed.in_reply_to.clone(),
                subject: parsed.subject.clone(),
                text: parsed.body_text.chars().take(20000).collect(),
                inbox: target_role == FolderRole::Inbox,
                authentication_failed: authentication_failed || parsed.from.len() != 1,
                verified_sender,
                ..Default::default()
            };
            let result = match self.gateway.check_message(&check).await {
                Ok(decision) if decision.allowed => decision,
                Ok(_) => {
                    return rejected(
                        550,
                        "5.7.1",
                        "Recipient policy refused this message.".into(),
                    )
                }
                Err(_) => return tempfail(451, "4.3.0", "Recipient policy unavailable.".into()),
            };
            if let Some(members) = result.members {
                for address in members {
                    let copy = InboundIngestInput {
                        raw_bytes: input.raw_bytes.clone(),
                        address,
                        workspace_id: Some(workspace_id.clone()),
                        mail_from: input.mail_from.clone(),
                        sender_ip: input.sender_ip,
                        helo_domain: input.helo_domain.clone(),
                        pre_resolved_route: None,
                        skip_auth_checks: input.skip_auth_checks,
                    };
                    let delivery = Box::pin(self.ingest_recipient(copy, true)).await;
                    if delivery.tempfail {
                        return delivery;
                    }
                }
                return InboundIngestDetailed {
                    accepted: true,
                    tempfail: false,
                    smtp_code: 250,
                    enhanced_code: "2.0.0".into(),
                    status: "accepted".into(),
                    message_id: Some(parsed.message_id),
                    folder: None,
                    reason: None,
                };
            }
        }
        // Resolve target mailbox in MailStore.
        let effective_addr = rule_outcome.route_to.as_deref().unwrap_or(&target_addr);
        let mailbox = match self
            .resolve_target_mailbox(
                &workspace_id,
                route_env.route.mailbox_id.as_deref(),
                effective_addr,
                rule_outcome.route_to.is_some(),
            )
            .await
        {
            Ok(Some(m)) => m,
            Ok(None) => {
                return rejected(
                    550,
                    "5.1.1",
                    format!("Recipient mailbox {effective_addr} does not exist."),
                );
            }
            Err(e) => {
                return tempfail(
                    451,
                    "4.3.0",
                    format!("Mailbox lookup failed: {}", e.message),
                );
            }
        };

        // Resolve/create label folders for any org rule `tag` actions.
        let mut label_ids = Vec::new();
        if !rule_outcome.tags.is_empty() {
            if let Ok(existing_folders) = self.store.list_folders(&workspace_id, &mailbox.id).await
            {
                for tag in &rule_outcome.tags {
                    if let Some(f) = existing_folders
                        .iter()
                        .find(|f| f.role.is_none() && f.name.eq_ignore_ascii_case(tag))
                    {
                        label_ids.push(f.id.clone());
                    } else if let Ok(created) = self
                        .store
                        .create_label_folder(
                            &workspace_id,
                            &mailbox.id,
                            &CreateFolderRequest {
                                name: tag.clone(),
                                role: None,
                                parent_id: None,
                            },
                        )
                        .await
                    {
                        label_ids.push(created.id);
                    }
                }
            }
        }

        // Prepend Authentication-Results header if produced.
        let stored_bytes = if let Some(ref hdr) = auth_header {
            let mut out = Vec::with_capacity(hdr.len() + input.raw_bytes.len());
            out.extend_from_slice(hdr.as_bytes());
            out.extend_from_slice(&input.raw_bytes);
            out
        } else {
            input.raw_bytes
        };

        let ingest_res = match self
            .store
            .ingest_message(IngestMessageInput {
                workspace_id: workspace_id.clone(),
                mailbox_id: mailbox.id.clone(),
                folder_role: Some(target_role),
                folder_id: None,
                raw_bytes: stored_bytes,
                idempotency_key: list_delivery.then(|| {
                    format!(
                        "group:{}:{}:{}",
                        target_addr, header_from, parsed.message_id
                    )
                }),
                received_at: now_ms,
                is_seen: false,
                is_flagged: false,
                is_draft: false,
                is_answered: false,
                ai_generated: parsed.ai_generated,
                label_ids: label_ids.clone(),
                limits,
            })
            .await
        {
            Ok(r) => r,
            Err(e) if e.code == ErrorCode::Forbidden => {
                return rejected(552, "5.2.2", e.message);
            }
            Err(e) if e.code == ErrorCode::InvalidInput => {
                return rejected(552, "5.6.0", e.message);
            }
            Err(e) => {
                return tempfail(
                    451,
                    "4.3.0",
                    format!("Message store failure: {}", e.message),
                );
            }
        };

        if !ingest_res.duplicate {
            let mut folder_ids = vec![ingest_res.folder_id.clone()];
            folder_ids.extend(label_ids.clone());
            let doc = SearchIndexDoc {
                message_id: ingest_res.message_id.clone(),
                workspace_id: workspace_id.clone(),
                mailbox_id: mailbox.id.clone(),
                thread_id: ingest_res.thread_id.clone(),
                rfc_message_id: ingest_res.rfc_message_id.clone(),
                folder_ids,
                labels: label_ids,
                subject: parsed.subject.clone(),
                body_text: parsed.body_text.clone(),
                from: header_from.to_string(),
                to: parsed.to.iter().map(|a| a.email.clone()).collect(),
                preview: parsed.preview.clone(),
                received_at: now_ms,
                sent_at: parsed.sent_at,
                sent_offset: parsed.sent_offset.clone(),
                has_attachment: !parsed.attachments.is_empty(),
                is_seen: false,
                is_flagged: false,
            };
            if let Err(e) = self.search.index_message(&doc).await {
                tracing::warn!(error = %e, "Search indexing error after inbound ingest");
            }

            // If SmtpInServer was given a distinct MailEventSink from MailStore, publish events here too.
            let same_sink = std::ptr::addr_eq(
                Arc::as_ptr(&self.events) as *const (),
                Arc::as_ptr(self.store.events()) as *const (),
            );
            if !same_sink {
                let _ = self
                    .events
                    .publish_modseq(
                        &mailbox.id,
                        &ModseqEvent {
                            folder_ids: vec![ingest_res.folder_id.clone()],
                            modseq: ingest_res.modseq,
                        },
                    )
                    .await;
                if target_role == FolderRole::Inbox {
                    let _ = self
                        .events
                        .publish_arrived(
                            &workspace_id,
                            &ArrivedEvent {
                                mailbox_id: mailbox.id.clone(),
                                address: mailbox.address.clone(),
                                message_id: ingest_res.message_id.clone(),
                                received_at: now_ms,
                                modseq: ingest_res.modseq,
                            },
                        )
                        .await;
                }
            }

            let from_addr = parsed.from.first().cloned().unwrap_or(EmailAddress {
                email: envelope_from.to_string(),
                name: None,
            });
            let _ = self
                .gateway
                .events_arrived(&EventsArrivedRequest {
                    workspace_id: workspace_id.clone(),
                    mailbox_id: mailbox.id.clone(),
                    address: mailbox.address.clone(),
                    message_id: ingest_res.message_id.clone(),
                    rfc_message_id: ingest_res.rfc_message_id.clone(),
                    folder_id: ingest_res.folder_id.clone(),
                    folder_role: Some(target_role),
                    from: from_addr,
                    return_path: parsed
                        .return_path
                        .clone()
                        .or_else(|| input.mail_from.clone()),
                    subject: parsed.subject.clone(),
                    received_at: now_ms,
                    is_seen: false,
                    auto_submitted: parsed.auto_submitted.clone(),
                    precedence: parsed.precedence.clone(),
                    list_unsubscribe: parsed.list_unsubscribe.clone(),
                })
                .await;
        }

        InboundIngestDetailed {
            accepted: true,
            tempfail: false,
            smtp_code: 250,
            enhanced_code: "2.0.0".to_string(),
            status: status_label,
            message_id: Some(ingest_res.message_id),
            folder: Some(folder_role_str(target_role).to_string()),
            reason: None,
        }
    }

    async fn resolve_target_mailbox(
        &self,
        workspace_id: &str,
        route_mailbox_id: Option<&str>,
        effective_addr: &str,
        rerouted_by_rule: bool,
    ) -> Result<Option<open_workspace_mail_model::api::MailboxRecord>, MailError> {
        if !rerouted_by_rule {
            if let Some(mid) = route_mailbox_id.filter(|s| !s.trim().is_empty()) {
                if let Some(mbx) = self.store.get_mailbox_by_id(workspace_id, mid).await? {
                    return Ok(Some(mbx));
                }
                if mid.contains('@') {
                    if let Some(mbx) = self.store.resolve_alias(workspace_id, mid).await? {
                        return Ok(Some(mbx));
                    }
                }
            }
        }
        self.store.resolve_alias(workspace_id, effective_addr).await
    }

    async fn correlate_dsn_bounce(&self, raw_bytes: &[u8], now_ms: i64) -> Result<(), MailError> {
        let Ok(Some(dsn)) = parse_dsn(raw_bytes) else {
            return Ok(());
        };
        let Some(ref env_id) = dsn.original_envelope_id else {
            return Ok(());
        };
        let env_id = env_id.trim();
        if env_id.is_empty() {
            return Ok(());
        }

        for rcpt in &dsn.recipients {
            let Some(entry) = self
                .store
                .find_outbox_by_env_and_rcpt(env_id, &rcpt.final_recipient)
                .await?
            else {
                continue;
            };

            let diag = match rcpt.diagnostic_code {
                Some(ref d) => format!("{} {d}", rcpt.status).trim().to_string(),
                None => rcpt.status.clone(),
            };
            let smtp_code = extract_smtp_code(rcpt.diagnostic_code.as_deref(), &rcpt.status);
            let remote_host = rcpt
                .remote_mta
                .clone()
                .or_else(|| dsn.reporting_mta.clone());

            if rcpt.action == "failed" || rcpt.status.starts_with('5') {
                self.store
                    .fail_outbox_permanent(
                        &entry.id,
                        false,
                        remote_host.as_deref(),
                        smtp_code,
                        &diag,
                        now_ms,
                    )
                    .await?;
                self.store
                    .record_delivery_event(&RecordDeliveryEventInput {
                        workspace_id: entry.workspace_id,
                        send_id: entry.send_id,
                        queue_id: Some(entry.id),
                        rfc_message_id: entry.rfc_message_id,
                        recipient: entry.rcpt_to,
                        status: DeliveryStatus::Bounced,
                        smtp_code,
                        smtp_reply: Some(diag),
                        remote_host,
                        attempt: entry.attempt_count + 1,
                        created_at: now_ms,
                    })
                    .await?;
            } else if rcpt.action == "delayed" || rcpt.status.starts_with('4') {
                self.store
                    .record_delivery_event(&RecordDeliveryEventInput {
                        workspace_id: entry.workspace_id,
                        send_id: entry.send_id,
                        queue_id: Some(entry.id),
                        rfc_message_id: entry.rfc_message_id,
                        recipient: entry.rcpt_to,
                        status: DeliveryStatus::Retrying,
                        smtp_code,
                        smtp_reply: Some(diag),
                        remote_host,
                        attempt: entry.attempt_count + 1,
                        created_at: now_ms,
                    })
                    .await?;
            }
        }
        Ok(())
    }
}

fn extract_smtp_code(diagnostic: Option<&str>, enhanced_status: &str) -> Option<i32> {
    if let Some(diag) = diagnostic {
        for tok in diag.split_whitespace() {
            if tok.len() == 3 && tok.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(code) = tok.parse::<i32>() {
                    if (400..=599).contains(&code) {
                        return Some(code);
                    }
                }
            }
        }
    }
    if enhanced_status.starts_with('5') {
        Some(550)
    } else if enhanced_status.starts_with('4') {
        Some(451)
    } else {
        None
    }
}

fn folder_role_str(role: FolderRole) -> &'static str {
    match role {
        FolderRole::Inbox => "inbox",
        FolderRole::Sent => "sent",
        FolderRole::Drafts => "drafts",
        FolderRole::Archive => "archive",
        FolderRole::Spam => "spam",
        FolderRole::Trash => "trash",
    }
}

fn rejected(smtp_code: u16, enhanced: &str, reason: String) -> InboundIngestDetailed {
    InboundIngestDetailed {
        accepted: false,
        tempfail: false,
        smtp_code,
        enhanced_code: enhanced.to_string(),
        status: "rejected".to_string(),
        message_id: None,
        folder: None,
        reason: Some(reason),
    }
}

fn tempfail(smtp_code: u16, enhanced: &str, reason: String) -> InboundIngestDetailed {
    InboundIngestDetailed {
        accepted: false,
        tempfail: true,
        smtp_code,
        enhanced_code: enhanced.to_string(),
        status: "tempfail".to_string(),
        message_id: None,
        folder: None,
        reason: Some(reason),
    }
}
