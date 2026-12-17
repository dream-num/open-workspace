use crate::config::{OutboxWorkerConfig, SmtpRelayConfig};
use crate::dkim::DkimSigner;
use crate::mx::{filter_ssrf_ips, MxLookupOutcome, MxResolver};
use crate::smtp_client::{deliver_direct_to_addr, deliver_via_relay, SmtpDeliveryOutcome};
use crate::{retry_delay_with_jitter_ms, MAX_CONNECTIONS_PER_MX_DOMAIN, OUTBOX_MAX_TTL_MS};
use chrono::Utc;
use futures_util::stream::{FuturesUnordered, StreamExt};
use open_workspace_mail_mime::{
    build_dsn, build_rfc5322, ensure_message_id, parse_rfc5322, BuildAttachmentInput,
    BuildMessageInput, DsnAction, DsnInput, MimeLimits,
};
use open_workspace_mail_model::api::OwnSendRequest;
use open_workspace_mail_model::bus::{ArrivedEvent, ModseqEvent, QueueWakeEvent};
use open_workspace_mail_model::events::{MailEventSink, MxRateLimiter};
use open_workspace_mail_model::{
    DeliveryStatus, EmailAddress, ErrorCode, FolderRole, MailError, MailboxStatus,
    RecipientOutcome, SendOutcome, SendRequest,
};
use open_workspace_mail_store::{
    DbPool, EnqueueOutboundRequest, IngestMessageInput, MailStore, OutboxEntry,
    RecordDeliveryEventInput,
};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, watch, Semaphore};
use uuid::Uuid;

const DELAY_WARNING_MS: i64 = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_SENDS_PER_DOMAIN_PER_MIN: u32 = 600;
const DEFAULT_SMTP_TIMEOUT: Duration = Duration::from_secs(30);

pub struct OutboxWorker {
    store: Arc<MailStore>,
    mime: Arc<MimeLimits>,
    events: Arc<dyn MailEventSink>,
    rate_limiter: Arc<dyn MxRateLimiter>,
    config: OutboxWorkerConfig,
    mx_resolver: MxResolver,
    domain_semaphores: Mutex<HashMap<String, Arc<Semaphore>>>,
    relay_overrides: Mutex<HashMap<String, SmtpRelayConfig>>,
    delay_warned: Mutex<HashSet<String>>,
}

impl OutboxWorker {
    pub fn new(
        store: Arc<MailStore>,
        mime: Arc<MimeLimits>,
        events: Arc<dyn MailEventSink>,
        rate_limiter: Arc<dyn MxRateLimiter>,
        config: OutboxWorkerConfig,
    ) -> Self {
        let mx_resolver = MxResolver::new().expect("MxResolver initialization must succeed");
        Self {
            store,
            mime,
            events,
            rate_limiter,
            config,
            mx_resolver,
            domain_semaphores: Mutex::new(HashMap::new()),
            relay_overrides: Mutex::new(HashMap::new()),
            delay_warned: Mutex::new(HashSet::new()),
        }
    }

    pub fn store(&self) -> &Arc<MailStore> {
        &self.store
    }

    pub fn config(&self) -> &OutboxWorkerConfig {
        &self.config
    }

    fn events_distinct_from_store(&self) -> bool {
        let mine = (Arc::as_ptr(&self.events) as *const ()).addr();
        let theirs = (Arc::as_ptr(self.store.events()) as *const ()).addr();
        mine != theirs
    }

    async fn emit_arrived_and_modseq(&self, notice: LocalEventNotice<'_>) {
        if !self.events_distinct_from_store() {
            return;
        }
        let _ = self
            .events
            .publish_modseq(
                notice.mailbox_id,
                &ModseqEvent {
                    folder_ids: vec![notice.folder_id.to_string()],
                    modseq: notice.modseq,
                },
            )
            .await;
        if notice.is_inbox {
            let _ = self
                .events
                .publish_arrived(
                    notice.workspace_id,
                    &ArrivedEvent {
                        mailbox_id: notice.mailbox_id.to_string(),
                        address: notice.address.to_string(),
                        message_id: notice.message_id.to_string(),
                        received_at: notice.received_at,
                        modseq: notice.modseq,
                    },
                )
                .await;
        }
    }

    fn domain_semaphore(&self, domain: &str) -> Arc<Semaphore> {
        let key = domain.trim().to_ascii_lowercase();
        let mut guard = self
            .domain_semaphores
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.len() > 2048 {
            guard.retain(|_, sem| sem.available_permits() < MAX_CONNECTIONS_PER_MX_DOMAIN);
        }
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(Semaphore::new(MAX_CONNECTIONS_PER_MX_DOMAIN)))
            .clone()
    }

    fn record_relay_override(&self, keys: &[String], relay: &SmtpRelayConfig) {
        let mut guard = self
            .relay_overrides
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.len() > 8192 {
            guard.clear();
        }
        for key in keys {
            guard.insert(key.clone(), relay.clone());
        }
    }

    fn lookup_relay_override(&self, entry: &OutboxEntry) -> Option<SmtpRelayConfig> {
        let guard = self
            .relay_overrides
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(cfg) = guard.get(&entry.id) {
            return Some(cfg.clone());
        }
        if let Some(ref sid) = entry.send_id {
            if let Some(cfg) = guard.get(sid) {
                return Some(cfg.clone());
            }
        }
        None
    }

    fn clear_relay_override(&self, entry: &OutboxEntry) {
        let mut guard = self
            .relay_overrides
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard.remove(&entry.id);
    }

    /// Background worker loop polling `mail_outbox_queue` and responding to wakeups and shutdown.
    pub async fn run(
        self: Arc<Self>,
        mut shutdown: watch::Receiver<bool>,
        mut wake_rx: mpsc::Receiver<()>,
    ) {
        let mut wake_closed = false;
        loop {
            if *shutdown.borrow() {
                break;
            }
            if let Err(err) = self.process_once().await {
                tracing::warn!(worker_id = %self.config.worker_id, error = %err, "outbox process_once failed");
            }
            if *shutdown.borrow() {
                break;
            }

            let sleep = tokio::time::sleep(self.config.poll_interval);
            tokio::pin!(sleep);

            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                msg = wake_rx.recv(), if !wake_closed => {
                    if msg.is_none() {
                        wake_closed = true;
                    }
                }
                _ = &mut sleep => {}
            }
        }
    }

    /// Claims and processes a single batch of due or lease-expired outbox entries at the current wall clock.
    pub async fn process_once(&self) -> Result<usize, MailError> {
        self.process_once_at(Utc::now().timestamp_millis()).await
    }

    /// Claims and processes a single batch of due or lease-expired outbox entries at `now_ms`.
    pub async fn process_once_at(&self, now_ms: i64) -> Result<usize, MailError> {
        let lease_ms = (self.config.lease_duration.as_millis() as i64).max(1_000);
        let max_concurrent = self.config.max_concurrent.max(1);
        let batch_limit = max_concurrent.min(500) as u32;

        let entries = retry_sqlite_busy(self.store.db().is_sqlite(), || {
            self.store
                .claim_outbox_batch(&self.config.worker_id, now_ms, lease_ms, batch_limit)
        })
        .await?;
        let count = entries.len();
        if count == 0 {
            return Ok(0);
        }

        let worker_sem = Arc::new(Semaphore::new(max_concurrent));
        let mut futs = FuturesUnordered::new();

        for entry in entries {
            let sem = worker_sem.clone();
            futs.push(async move {
                let _permit = sem.acquire_owned().await.ok();
                self.process_entry(entry, now_ms).await
            });
        }

        while let Some(res) = futs.next().await {
            if let Err(err) = res {
                tracing::warn!(worker_id = %self.config.worker_id, error = %err, "failed processing outbox entry");
            }
        }

        Ok(count)
    }

    /// Submits a user/Web Mail/agent message from `mailbox_id`, delivering local recipients
    /// immediately and queueing external recipients in `mail_outbox_queue`.
    pub async fn submit_send(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        req: &SendRequest,
    ) -> Result<SendOutcome, MailError> {
        let mbx = self
            .store
            .get_mailbox_by_id(workspace_id, mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Sender mailbox not found."))?;
        if mbx.status != MailboxStatus::Active {
            return Err(MailError::new(
                ErrorCode::Forbidden,
                "Retained or disabled mailbox cannot send messages.",
            ));
        }

        if let Some(existing) = self
            .find_recorded_send_outcome(workspace_id, &req.send, Some(&req.message_id))
            .await?
        {
            return Ok(existing);
        }

        let from_addr = parse_email_address(&req.from)?;
        let from_domain = from_addr
            .email
            .split('@')
            .nth(1)
            .unwrap_or("openworkspace.local");

        let to_addrs = parse_email_address_list(&req.to)?;
        let cc_addrs = parse_email_address_list(&req.cc)?;
        let bcc_addrs = parse_email_address_list(&req.bcc)?;
        let all_recipients = collect_unique_emails(&[&to_addrs, &cc_addrs, &bcc_addrs]);
        if all_recipients.is_empty() {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Send request requires at least one recipient.",
            ));
        }

        let rfc_message_id = ensure_message_id(
            if req.message_id.trim().is_empty() {
                None
            } else {
                Some(&req.message_id)
            },
            from_domain,
        );
        let env_id = env_id_for_send(&req.send);

        let mut attachments = Vec::with_capacity(req.attachments.len());
        for att in &req.attachments {
            let (bytes, _) = self.store.get_blob_raw(&att.blob_id).await?;
            attachments.push(BuildAttachmentInput {
                filename: att.name.clone(),
                content_type: att.content_type.clone(),
                bytes: bytes.to_vec(),
                cid: att.cid.clone(),
                is_inline: att.inline.unwrap_or(false),
            });
        }

        let now_ms = Utc::now().timestamp_millis();
        let now_secs = now_ms / 1_000;

        let sent_input = BuildMessageInput {
            message_id: rfc_message_id.clone(),
            from: from_addr.clone(),
            // Envelope delivery must not expose an expanded group roster in the message.
            to: req
                .visible_to
                .as_ref()
                .map(|list| parse_email_address_list(list))
                .transpose()?
                .unwrap_or(to_addrs),
            cc: req
                .visible_cc
                .as_ref()
                .map(|list| parse_email_address_list(list))
                .transpose()?
                .unwrap_or(cc_addrs),
            bcc: bcc_addrs.clone(),
            reply_to: parse_email_address_list(&req.reply_to)?,
            subject: req.subject.clone(),
            text: req.text.clone(),
            html: req.html.clone(),
            in_reply_to: req.in_reply_to.clone(),
            references: req.references.clone(),
            language: None,
            auto_submitted: None,
            calendar: None,
            attachments: attachments.clone(),
            headers: req.headers.clone(),
            ai_generated: req.ai_generated,
            redact_bcc: false,
            sent_at_secs: Some(now_secs),
        };
        let sent_raw = build_rfc5322(&sent_input)?;

        let wire_input = BuildMessageInput {
            redact_bcc: true,
            ..sent_input
        };
        let wire_raw = build_rfc5322(&wire_input)?;

        // File sender's copy in Sent before dispatching.
        let _sent_res = retry_sqlite_busy(self.store.db().is_sqlite(), || {
            self.store.ingest_message(IngestMessageInput {
                workspace_id: workspace_id.to_string(),
                mailbox_id: mailbox_id.to_string(),
                folder_role: Some(FolderRole::Sent),
                folder_id: None,
                raw_bytes: sent_raw.clone(),
                idempotency_key: Some(format!("sent:{}", req.send)),
                received_at: now_ms,
                is_seen: true,
                is_flagged: false,
                is_draft: false,
                is_answered: false,
                ai_generated: req.ai_generated,
                label_ids: Vec::new(),
                limits: *self.mime,
            })
        })
        .await?;

        self.dispatch_recipients(DispatchParams {
            workspace_id,
            sender_mailbox_id: Some(mailbox_id),
            send_id: &req.send,
            rfc_message_id: &rfc_message_id,
            env_id: &env_id,
            mail_from: &from_addr.email,
            recipients: &all_recipients,
            wire_raw: &wire_raw,
            ai_generated: req.ai_generated,
            relay_override: None,
            now_ms,
        })
        .await
    }

    /// Submits a workspace system message (`OUTBOUND_MAIL`, no `Sent` copy).
    pub async fn submit_own(&self, req: &OwnSendRequest) -> Result<SendOutcome, MailError> {
        if let Some(existing) = self
            .find_recorded_send_outcome(&req.workspace_id, &req.send_id, None)
            .await?
        {
            return Ok(existing);
        }

        let clean_from = parse_email_address(&req.from.email)?;
        let from_addr = EmailAddress {
            email: clean_from.email,
            name: req.from.name.clone().or(clean_from.name),
        };
        let from_domain = from_addr
            .email
            .split('@')
            .nth(1)
            .unwrap_or("openworkspace.local");

        let raw_to_parts: Vec<String> = req
            .to
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let to_addrs = parse_email_address_list(&raw_to_parts)?;
        let all_recipients = collect_unique_emails(&[&to_addrs]);
        if all_recipients.is_empty() {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "OwnSendRequest requires at least one valid recipient.",
            ));
        }

        let rfc_message_id = ensure_message_id(None, from_domain);
        let env_id = env_id_for_send(&req.send_id);
        let now_ms = Utc::now().timestamp_millis();

        let headers = req
            .headers
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let wire_raw = build_rfc5322(&BuildMessageInput {
            message_id: rfc_message_id.clone(),
            from: from_addr.clone(),
            to: to_addrs,
            cc: Vec::new(),
            bcc: Vec::new(),
            reply_to: Vec::new(),
            subject: req.subject.clone(),
            text: req.text.clone(),
            html: req.html.clone(),
            in_reply_to: None,
            references: Vec::new(),
            language: req.language.clone(),
            auto_submitted: req.auto_submitted.clone(),
            calendar: req.calendar.clone(),
            attachments: Vec::new(),
            headers,
            ai_generated: false,
            redact_bcc: true,
            sent_at_secs: Some(now_ms / 1_000),
        })?;

        let relay_override = req.relay.as_ref().map(SmtpRelayConfig::from);

        self.dispatch_recipients(DispatchParams {
            workspace_id: &req.workspace_id,
            sender_mailbox_id: None,
            send_id: &req.send_id,
            rfc_message_id: &rfc_message_id,
            env_id: &env_id,
            mail_from: &from_addr.email,
            recipients: &all_recipients,
            wire_raw: &wire_raw,
            ai_generated: false,
            relay_override,
            now_ms,
        })
        .await
    }

    /// Submits a raw RFC 5322 message received over authenticated SMTP Submission (`:587` / `:465`).
    pub async fn submit_raw_submission(
        &self,
        workspace_id: &str,
        mailbox_id: &str,
        mail_from: &str,
        rcpt_to: &[String],
        raw: &[u8],
        relay_override: Option<SmtpRelayConfig>,
    ) -> Result<SendOutcome, MailError> {
        let mbx = self
            .store
            .get_mailbox_by_id(workspace_id, mailbox_id)
            .await?
            .ok_or_else(|| MailError::new(ErrorCode::NotFound, "Sender mailbox not found."))?;
        if mbx.status != MailboxStatus::Active {
            return Err(MailError::new(
                ErrorCode::Forbidden,
                "Retained or disabled mailbox cannot submit mail.",
            ));
        }

        let from_addr = parse_email_address(mail_from)?;
        let rcpt_addrs = parse_email_address_list(rcpt_to)?;
        let all_recipients = collect_unique_emails(&[&rcpt_addrs]);
        if all_recipients.is_empty() {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Submission requires at least one recipient.",
            ));
        }

        let parsed = parse_rfc5322(raw, &self.mime)?;
        let send_id = Uuid::new_v4().to_string();
        let env_id = send_id.clone();
        let now_ms = Utc::now().timestamp_millis();

        // Store original copy in Sent, then strip Bcc headers before external transmission.
        let _sent_res = retry_sqlite_busy(self.store.db().is_sqlite(), || {
            self.store.ingest_message(IngestMessageInput {
                workspace_id: workspace_id.to_string(),
                mailbox_id: mailbox_id.to_string(),
                folder_role: Some(FolderRole::Sent),
                folder_id: None,
                raw_bytes: raw.to_vec(),
                idempotency_key: Some(format!("sent:{send_id}")),
                received_at: now_ms,
                is_seen: true,
                is_flagged: false,
                is_draft: false,
                is_answered: false,
                ai_generated: parsed.ai_generated,
                label_ids: Vec::new(),
                limits: *self.mime,
            })
        })
        .await?;

        let wire_raw = strip_bcc_headers(raw);

        self.dispatch_recipients(DispatchParams {
            workspace_id,
            sender_mailbox_id: Some(mailbox_id),
            send_id: &send_id,
            rfc_message_id: &parsed.message_id,
            env_id: &env_id,
            mail_from: &from_addr.email,
            recipients: &all_recipients,
            wire_raw: &wire_raw,
            ai_generated: parsed.ai_generated,
            relay_override,
            now_ms,
        })
        .await
    }

    async fn dispatch_recipients(
        &self,
        params: DispatchParams<'_>,
    ) -> Result<SendOutcome, MailError> {
        let mut outcomes = Vec::with_capacity(params.recipients.len());
        let mut external_rcpts = Vec::new();

        for rcpt in params.recipients {
            let rcpt_domain = rcpt.split('@').nth(1).unwrap_or("");
            if let Some(domain_rec) = self.store.get_domain_by_name(rcpt_domain).await? {
                if let Some(target_mbx) = self
                    .store
                    .resolve_alias(&domain_rec.workspace_id, rcpt)
                    .await?
                {
                    let ingest = self
                        .store
                        .ingest_message(IngestMessageInput {
                            workspace_id: domain_rec.workspace_id.clone(),
                            mailbox_id: target_mbx.id.clone(),
                            folder_role: Some(FolderRole::Inbox),
                            folder_id: None,
                            raw_bytes: params.wire_raw.to_vec(),
                            idempotency_key: Some(format!("local:{}:{rcpt}", params.send_id)),
                            received_at: params.now_ms,
                            is_seen: false,
                            is_flagged: false,
                            is_draft: false,
                            is_answered: false,
                            ai_generated: params.ai_generated,
                            label_ids: Vec::new(),
                            limits: *self.mime,
                        })
                        .await?;

                    if !ingest.duplicate {
                        self.emit_arrived_and_modseq(LocalEventNotice {
                            workspace_id: &domain_rec.workspace_id,
                            mailbox_id: &target_mbx.id,
                            address: &target_mbx.address,
                            message_id: &ingest.message_id,
                            folder_id: &ingest.folder_id,
                            received_at: params.now_ms,
                            modseq: ingest.modseq,
                            is_inbox: true,
                        })
                        .await;
                    }

                    self.store
                        .record_delivery_event(&RecordDeliveryEventInput {
                            workspace_id: params.workspace_id.to_string(),
                            send_id: Some(params.send_id.to_string()),
                            queue_id: None,
                            rfc_message_id: params.rfc_message_id.to_string(),
                            recipient: rcpt.clone(),
                            status: DeliveryStatus::Delivered,
                            smtp_code: Some(250),
                            smtp_reply: Some("250 2.0.0 Delivered locally".to_string()),
                            remote_host: Some("local".to_string()),
                            attempt: 1,
                            created_at: params.now_ms,
                        })
                        .await?;

                    outcomes.push(RecipientOutcome {
                        address: rcpt.clone(),
                        state: "accepted".to_string(),
                        reply: Some("250 2.0.0 Delivered locally".to_string()),
                        status: Some(DeliveryStatus::Delivered),
                    });
                } else {
                    let reply = "550 5.1.1 User unknown".to_string();
                    self.store
                        .record_delivery_event(&RecordDeliveryEventInput {
                            workspace_id: params.workspace_id.to_string(),
                            send_id: Some(params.send_id.to_string()),
                            queue_id: None,
                            rfc_message_id: params.rfc_message_id.to_string(),
                            recipient: rcpt.clone(),
                            status: DeliveryStatus::Bounced,
                            smtp_code: Some(550),
                            smtp_reply: Some(reply.clone()),
                            remote_host: Some("local".to_string()),
                            attempt: 1,
                            created_at: params.now_ms,
                        })
                        .await?;
                    outcomes.push(RecipientOutcome {
                        address: rcpt.clone(),
                        state: "refused".to_string(),
                        reply: Some(reply),
                        status: Some(DeliveryStatus::Bounced),
                    });
                }
            } else if is_invalid_rfc2606_domain(rcpt_domain)
                || (self.config.test_mode
                    && self.config.test_peer_addr.is_none()
                    && params.relay_override.is_none()
                    && self.config.relay.is_none())
            {
                let reply =
                    "550 5.1.2 Relaying to outside domains disabled in test mode".to_string();
                let event = RecordDeliveryEventInput {
                    workspace_id: params.workspace_id.to_string(),
                    send_id: Some(params.send_id.to_string()),
                    queue_id: None,
                    rfc_message_id: params.rfc_message_id.to_string(),
                    recipient: rcpt.clone(),
                    status: DeliveryStatus::Bounced,
                    smtp_code: Some(550),
                    smtp_reply: Some(reply.clone()),
                    remote_host: None,
                    attempt: 1,
                    created_at: params.now_ms,
                };
                retry_sqlite_busy(self.store.db().is_sqlite(), || {
                    self.store.record_delivery_event(&event)
                })
                .await?;
                outcomes.push(RecipientOutcome {
                    address: rcpt.clone(),
                    state: "refused".to_string(),
                    reply: Some(reply),
                    status: Some(DeliveryStatus::Bounced),
                });
            } else {
                external_rcpts.push(rcpt.clone());
            }
        }

        if !external_rcpts.is_empty() {
            let blob = self
                .store
                .store_blob("message/rfc822", params.wire_raw)
                .await?
                .blob_key;
            let entries = self
                .store
                .enqueue_outbound(&EnqueueOutboundRequest {
                    workspace_id: params.workspace_id.to_string(),
                    send_id: Some(params.send_id.to_string()),
                    mailbox_id: params.sender_mailbox_id.map(str::to_string),
                    rfc_message_id: params.rfc_message_id.to_string(),
                    env_id: params.env_id.to_string(),
                    mail_from: params.mail_from.to_string(),
                    recipients: external_rcpts,
                    raw_blob_key: blob,
                    next_retry_at: params.now_ms,
                    expires_at: params.now_ms + OUTBOX_MAX_TTL_MS,
                })
                .await?;

            if let Some(ref relay) = params.relay_override {
                let mut keys: Vec<String> = entries.iter().map(|e| e.id.clone()).collect();
                keys.push(params.send_id.to_string());
                self.record_relay_override(&keys, relay);
            }

            for entry in &entries {
                self.store
                    .record_delivery_event(&RecordDeliveryEventInput {
                        workspace_id: params.workspace_id.to_string(),
                        send_id: Some(params.send_id.to_string()),
                        queue_id: Some(entry.id.clone()),
                        rfc_message_id: params.rfc_message_id.to_string(),
                        recipient: entry.rcpt_to.clone(),
                        status: DeliveryStatus::Queued,
                        smtp_code: None,
                        smtp_reply: Some("Queued for outbound delivery".to_string()),
                        remote_host: None,
                        attempt: 0,
                        created_at: params.now_ms,
                    })
                    .await?;

                if self.events_distinct_from_store() {
                    let _ = self
                        .events
                        .publish_queue_wake(&QueueWakeEvent {
                            workspace_id: entry.workspace_id.clone(),
                            queue_id: entry.id.clone(),
                            rcpt_domain: entry.rcpt_domain.clone(),
                        })
                        .await;
                }

                outcomes.push(RecipientOutcome {
                    address: entry.rcpt_to.clone(),
                    state: "accepted".to_string(),
                    reply: Some("Queued for outbound delivery".to_string()),
                    status: Some(DeliveryStatus::Queued),
                });
            }
        }

        let accepted_count = outcomes.iter().filter(|o| o.state == "accepted").count();
        let state = if accepted_count == outcomes.len() {
            "submitted"
        } else if accepted_count == 0 {
            "refused"
        } else {
            "partial"
        };

        Ok(SendOutcome {
            send: params.send_id.to_string(),
            message_id: params.rfc_message_id.to_string(),
            submission: Some(params.send_id.to_string()),
            state: state.to_string(),
            recipients: outcomes,
            found: None,
            env_id: Some(params.env_id.to_string()),
        })
    }

    async fn find_recorded_send_outcome(
        &self,
        workspace_id: &str,
        send_id: &str,
        fallback_message_id: Option<&str>,
    ) -> Result<Option<SendOutcome>, MailError> {
        let rows: Vec<(String, String, Option<String>, String)> = match self.store.db() {
            DbPool::Sqlite(pool) => sqlx::query_as(
                "SELECT recipient, status, smtp_reply, rfc_message_id
                 FROM mail_delivery_events
                 WHERE workspace_id = $1 AND send_id = $2
                 ORDER BY created_at ASC",
            )
            .bind(workspace_id)
            .bind(send_id)
            .fetch_all(pool)
            .await
            .map_err(|e| MailError::new(ErrorCode::Internal, format!("Database error: {e}")))?,
            DbPool::Postgres(pool) => sqlx::query_as(
                "SELECT recipient, status, smtp_reply, rfc_message_id
                 FROM mail_delivery_events
                 WHERE workspace_id = $1 AND send_id = $2
                 ORDER BY created_at ASC",
            )
            .bind(workspace_id)
            .bind(send_id)
            .fetch_all(pool)
            .await
            .map_err(|e| MailError::new(ErrorCode::Internal, format!("Database error: {e}")))?,
        };

        if rows.is_empty() {
            return Ok(None);
        }

        let mut msg_id = fallback_message_id.unwrap_or_default().to_string();
        let mut latest_by_rcpt: HashMap<String, (DeliveryStatus, Option<String>)> = HashMap::new();
        let mut order: Vec<String> = Vec::new();
        for (rcpt, status_str, reply, rfc_id) in rows {
            if msg_id.is_empty() {
                msg_id = rfc_id;
            }
            let status = parse_delivery_status(&status_str);
            if !latest_by_rcpt.contains_key(&rcpt) {
                order.push(rcpt.clone());
            }
            latest_by_rcpt.insert(rcpt, (status, reply));
        }

        let outcomes: Vec<RecipientOutcome> = order
            .into_iter()
            .filter_map(|rcpt| {
                let (status, reply) = latest_by_rcpt.remove(&rcpt)?;
                let st = if matches!(status, DeliveryStatus::Bounced) {
                    "refused"
                } else {
                    "accepted"
                };
                Some(RecipientOutcome {
                    address: rcpt,
                    state: st.to_string(),
                    reply,
                    status: Some(status),
                })
            })
            .collect();

        let accepted = outcomes.iter().filter(|o| o.state == "accepted").count();
        let overall = if accepted == outcomes.len() {
            "submitted"
        } else if accepted == 0 {
            "refused"
        } else {
            "partial"
        };

        Ok(Some(SendOutcome {
            send: send_id.to_string(),
            message_id: msg_id,
            submission: Some(send_id.to_string()),
            state: overall.to_string(),
            recipients: outcomes,
            found: Some(true),
            env_id: Some(env_id_for_send(send_id)),
        }))
    }

    async fn process_entry(&self, entry: OutboxEntry, now_ms: i64) -> Result<(), MailError> {
        // 1. 72h TTL expiration check.
        if now_ms >= entry.expires_at {
            let diag = entry.last_smtp_reply.clone().unwrap_or_else(|| {
                "550 5.4.7 Message expired in outbox queue (72h TTL exceeded)".to_string()
            });
            self.store
                .fail_outbox_permanent(
                    &entry.id,
                    true,
                    entry.remote_host.as_deref(),
                    entry.last_smtp_code.or(Some(554)),
                    &diag,
                    now_ms,
                )
                .await?;
            self.store
                .record_delivery_event(&RecordDeliveryEventInput {
                    workspace_id: entry.workspace_id.clone(),
                    send_id: entry.send_id.clone(),
                    queue_id: Some(entry.id.clone()),
                    rfc_message_id: entry.rfc_message_id.clone(),
                    recipient: entry.rcpt_to.clone(),
                    status: DeliveryStatus::Bounced,
                    smtp_code: entry.last_smtp_code.or(Some(554)),
                    smtp_reply: Some(diag.clone()),
                    remote_host: entry.remote_host.clone(),
                    attempt: entry.attempt_count + 1,
                    created_at: now_ms,
                })
                .await?;
            self.emit_dsn_for_entry(
                &entry,
                DsnAction::Failed,
                "5.4.7",
                &diag,
                &format!("dsn-expire:{}", entry.id),
                now_ms,
            )
            .await?;
            self.clear_relay_override(&entry);
            return Ok(());
        }

        // 2. Local same-deployment delivery check (zero SMTP hop).
        if let Some(domain_rec) = self.store.get_domain_by_name(&entry.rcpt_domain).await? {
            if let Some(target_mbx) = self
                .store
                .resolve_alias(&domain_rec.workspace_id, &entry.rcpt_to)
                .await?
            {
                let (raw_bytes, _) = self.store.get_blob_raw(&entry.raw_blob_key).await?;
                let ingest = self
                    .store
                    .ingest_message(IngestMessageInput {
                        workspace_id: domain_rec.workspace_id.clone(),
                        mailbox_id: target_mbx.id.clone(),
                        folder_role: Some(FolderRole::Inbox),
                        folder_id: None,
                        raw_bytes: raw_bytes.to_vec(),
                        idempotency_key: Some(format!("outbox-local:{}", entry.id)),
                        received_at: now_ms,
                        is_seen: false,
                        is_flagged: false,
                        is_draft: false,
                        is_answered: false,
                        ai_generated: false,
                        label_ids: Vec::new(),
                        limits: *self.mime,
                    })
                    .await?;
                if !ingest.duplicate {
                    self.emit_arrived_and_modseq(LocalEventNotice {
                        workspace_id: &domain_rec.workspace_id,
                        mailbox_id: &target_mbx.id,
                        address: &target_mbx.address,
                        message_id: &ingest.message_id,
                        folder_id: &ingest.folder_id,
                        received_at: now_ms,
                        modseq: ingest.modseq,
                        is_inbox: true,
                    })
                    .await;
                }
                self.store
                    .mark_outbox_delivered(
                        &entry.id,
                        "local",
                        250,
                        "250 2.0.0 Delivered locally",
                        now_ms,
                    )
                    .await?;
                self.store
                    .record_delivery_event(&RecordDeliveryEventInput {
                        workspace_id: entry.workspace_id.clone(),
                        send_id: entry.send_id.clone(),
                        queue_id: Some(entry.id.clone()),
                        rfc_message_id: entry.rfc_message_id.clone(),
                        recipient: entry.rcpt_to.clone(),
                        status: DeliveryStatus::Delivered,
                        smtp_code: Some(250),
                        smtp_reply: Some("250 2.0.0 Delivered locally".to_string()),
                        remote_host: Some("local".to_string()),
                        attempt: entry.attempt_count + 1,
                        created_at: now_ms,
                    })
                    .await?;
                self.clear_relay_override(&entry);
                return Ok(());
            } else {
                let diag = "550 5.1.1 User unknown";
                self.store
                    .fail_outbox_permanent(&entry.id, false, Some("local"), Some(550), diag, now_ms)
                    .await?;
                self.store
                    .record_delivery_event(&RecordDeliveryEventInput {
                        workspace_id: entry.workspace_id.clone(),
                        send_id: entry.send_id.clone(),
                        queue_id: Some(entry.id.clone()),
                        rfc_message_id: entry.rfc_message_id.clone(),
                        recipient: entry.rcpt_to.clone(),
                        status: DeliveryStatus::Bounced,
                        smtp_code: Some(550),
                        smtp_reply: Some(diag.to_string()),
                        remote_host: Some("local".to_string()),
                        attempt: entry.attempt_count + 1,
                        created_at: now_ms,
                    })
                    .await?;
                self.emit_dsn_for_entry(
                    &entry,
                    DsnAction::Failed,
                    "5.1.1",
                    diag,
                    &format!("dsn-bounce:{}", entry.id),
                    now_ms,
                )
                .await?;
                self.clear_relay_override(&entry);
                return Ok(());
            }
        }

        // 3. Per-domain MX rate limiting.
        let allowed = self
            .rate_limiter
            .acquire_domain_slot(&entry.rcpt_domain, DEFAULT_MAX_SENDS_PER_DOMAIN_PER_MIN)
            .await
            .unwrap_or(true);
        if !allowed {
            let next_retry = (now_ms + 5_000).min(entry.expires_at);
            self.store
                .reschedule_outbox(
                    &entry.id,
                    entry.attempt_count,
                    next_retry,
                    entry.remote_host.as_deref(),
                    Some(421),
                    "421 4.7.0 Deferred by outbound per-domain rate limiter",
                    now_ms,
                )
                .await?;
            return Ok(());
        }

        // 4. Per-MX-domain concurrent connection cap (MAX_CONNECTIONS_PER_MX_DOMAIN = 10).
        let dom_sem = self.domain_semaphore(&entry.rcpt_domain);
        let _dom_permit = dom_sem.acquire().await.map_err(|_| {
            MailError::new(ErrorCode::Internal, "Domain semaphore closed unexpectedly")
        })?;

        // 5. Load raw RFC 5322 blob & sign with DKIM if sender domain is provisioned locally.
        let (raw_bytes, _) = self.store.get_blob_raw(&entry.raw_blob_key).await?;
        let signed_bytes = self
            .maybe_dkim_sign(&entry.mail_from, raw_bytes.as_ref())
            .await?;

        // 6. Deliver via SmartHost Relay or Direct MX (with SSRF guard).
        let effective_relay = self
            .lookup_relay_override(&entry)
            .or_else(|| self.config.relay.clone());

        let outcome = if let Some(ref relay) = effective_relay {
            self.send_via_relay(&entry, relay, &signed_bytes).await
        } else {
            self.send_direct_mx(&entry, &signed_bytes).await
        };

        // 7. Persist outcome, schedule retries, and emit 24h delay warning / bounce DSN.
        match outcome {
            SmtpDeliveryOutcome::Accepted {
                remote_host,
                smtp_code,
                smtp_reply,
            } => {
                self.store
                    .mark_outbox_delivered(&entry.id, &remote_host, smtp_code, &smtp_reply, now_ms)
                    .await?;
                self.store
                    .record_delivery_event(&RecordDeliveryEventInput {
                        workspace_id: entry.workspace_id.clone(),
                        send_id: entry.send_id.clone(),
                        queue_id: Some(entry.id.clone()),
                        rfc_message_id: entry.rfc_message_id.clone(),
                        recipient: entry.rcpt_to.clone(),
                        status: DeliveryStatus::Accepted,
                        smtp_code: Some(smtp_code),
                        smtp_reply: Some(smtp_reply),
                        remote_host: Some(remote_host),
                        attempt: entry.attempt_count + 1,
                        created_at: now_ms,
                    })
                    .await?;
                self.clear_relay_override(&entry);
            }
            SmtpDeliveryOutcome::TransientFailure {
                remote_host,
                smtp_code,
                smtp_reply,
            } => {
                let next_attempt = entry.attempt_count + 1;
                let delay_ms = retry_delay_with_jitter_ms(next_attempt.max(1) as u32);
                let next_retry_at = (now_ms + delay_ms).min(entry.expires_at);
                self.store
                    .reschedule_outbox(
                        &entry.id,
                        next_attempt,
                        next_retry_at,
                        remote_host.as_deref(),
                        smtp_code,
                        &smtp_reply,
                        now_ms,
                    )
                    .await?;
                self.store
                    .record_delivery_event(&RecordDeliveryEventInput {
                        workspace_id: entry.workspace_id.clone(),
                        send_id: entry.send_id.clone(),
                        queue_id: Some(entry.id.clone()),
                        rfc_message_id: entry.rfc_message_id.clone(),
                        recipient: entry.rcpt_to.clone(),
                        status: DeliveryStatus::Retrying,
                        smtp_code,
                        smtp_reply: Some(smtp_reply.clone()),
                        remote_host: remote_host.clone(),
                        attempt: next_attempt,
                        created_at: now_ms,
                    })
                    .await?;

                if now_ms.saturating_sub(entry.created_at) >= DELAY_WARNING_MS {
                    let should_warn = {
                        let mut warned =
                            self.delay_warned.lock().unwrap_or_else(|p| p.into_inner());
                        if warned.len() > 8192 {
                            warned.clear();
                        }
                        warned.insert(entry.id.clone())
                    };
                    if should_warn {
                        let status_code = extract_enhanced_status(&smtp_reply, "4.4.1");
                        self.emit_dsn_for_entry(
                            &entry,
                            DsnAction::Delayed,
                            &status_code,
                            &smtp_reply,
                            &format!("dsn-delay:{}", entry.id),
                            now_ms,
                        )
                        .await?;
                    }
                }
            }
            SmtpDeliveryOutcome::PermanentFailure {
                remote_host,
                smtp_code,
                smtp_reply,
            } => {
                self.store
                    .fail_outbox_permanent(
                        &entry.id,
                        false,
                        remote_host.as_deref(),
                        smtp_code,
                        &smtp_reply,
                        now_ms,
                    )
                    .await?;
                self.store
                    .record_delivery_event(&RecordDeliveryEventInput {
                        workspace_id: entry.workspace_id.clone(),
                        send_id: entry.send_id.clone(),
                        queue_id: Some(entry.id.clone()),
                        rfc_message_id: entry.rfc_message_id.clone(),
                        recipient: entry.rcpt_to.clone(),
                        status: DeliveryStatus::Bounced,
                        smtp_code,
                        smtp_reply: Some(smtp_reply.clone()),
                        remote_host: remote_host.clone(),
                        attempt: entry.attempt_count + 1,
                        created_at: now_ms,
                    })
                    .await?;
                let status_code = extract_enhanced_status(&smtp_reply, "5.1.1");
                self.emit_dsn_for_entry(
                    &entry,
                    DsnAction::Failed,
                    &status_code,
                    &smtp_reply,
                    &format!("dsn-bounce:{}", entry.id),
                    now_ms,
                )
                .await?;
                self.clear_relay_override(&entry);
            }
        }

        Ok(())
    }

    async fn maybe_dkim_sign(&self, mail_from: &str, raw: &[u8]) -> Result<Vec<u8>, MailError> {
        let trimmed = mail_from.trim();
        if trimmed.is_empty() || trimmed == "<>" {
            return Ok(raw.to_vec());
        }
        let Some((_, domain)) = trimmed.split_once('@') else {
            return Ok(raw.to_vec());
        };
        let clean_domain = domain.trim_end_matches('>').trim().to_ascii_lowercase();
        if clean_domain.is_empty() {
            return Ok(raw.to_vec());
        }
        if let Some(signer) =
            DkimSigner::load_for_domain(&self.store, self.config.sealer.as_deref(), &clean_domain)
                .await?
        {
            return signer.sign(raw);
        }
        Ok(raw.to_vec())
    }

    async fn send_via_relay(
        &self,
        entry: &OutboxEntry,
        relay: &SmtpRelayConfig,
        raw: &[u8],
    ) -> SmtpDeliveryOutcome {
        let host = relay.host.trim();
        if host.is_empty() {
            return SmtpDeliveryOutcome::PermanentFailure {
                remote_host: None,
                smtp_code: Some(550),
                smtp_reply: "550 5.7.1 Empty SmartHost relay hostname".to_string(),
            };
        }

        let resolved: Vec<SocketAddr> = match tokio::net::lookup_host((host, relay.port)).await {
            Ok(addrs) => addrs.collect(),
            Err(e) => {
                return SmtpDeliveryOutcome::TransientFailure {
                    remote_host: Some(format!("{host}:{}", relay.port)),
                    smtp_code: Some(421),
                    smtp_reply: format!("421 4.4.3 Relay DNS lookup failed: {e}"),
                };
            }
        };

        let ips: Vec<std::net::IpAddr> = resolved.iter().map(|a| a.ip()).collect();
        let allowed_ips = match filter_ssrf_ips(&ips, self.config.allow_loopback_in_test) {
            Ok(v) => v,
            Err(e) => {
                return SmtpDeliveryOutcome::PermanentFailure {
                    remote_host: Some(format!("{host}:{}", relay.port)),
                    smtp_code: Some(550),
                    smtp_reply: e.message,
                };
            }
        };

        let Some(&target_ip) = allowed_ips.first() else {
            return SmtpDeliveryOutcome::TransientFailure {
                remote_host: Some(format!("{host}:{}", relay.port)),
                smtp_code: Some(421),
                smtp_reply: "421 4.4.3 Relay resolved no usable IP addresses".to_string(),
            };
        };

        let peer_addr = SocketAddr::new(target_ip, relay.port);
        deliver_via_relay(
            peer_addr,
            relay,
            &self.config.ehlo_domain,
            &entry.mail_from,
            &entry.rcpt_to,
            &entry.env_id,
            raw,
            self.config.allow_loopback_in_test,
            DEFAULT_SMTP_TIMEOUT,
        )
        .await
    }

    async fn send_direct_mx(&self, entry: &OutboxEntry, raw: &[u8]) -> SmtpDeliveryOutcome {
        if let Some(peer_addr) = self.config.test_peer_addr {
            if !self.config.allow_loopback_in_test {
                if let Err(err) = filter_ssrf_ips(&[peer_addr.ip()], false) {
                    return SmtpDeliveryOutcome::PermanentFailure {
                        remote_host: Some(peer_addr.to_string()),
                        smtp_code: Some(550),
                        smtp_reply: err.message,
                    };
                }
            }
            let label = format!("{} ({peer_addr})", entry.rcpt_domain);
            return deliver_direct_to_addr(
                peer_addr,
                &entry.rcpt_domain,
                &label,
                &self.config.ehlo_domain,
                &entry.mail_from,
                &entry.rcpt_to,
                &entry.env_id,
                raw,
                self.config.allow_loopback_in_test,
                DEFAULT_SMTP_TIMEOUT,
            )
            .await;
        }

        if self.config.allow_loopback_in_test {
            if let Some(routes) = self
                .config
                .test_mx_routes
                .as_ref()
                .and_then(|m| m.get(&entry.rcpt_domain))
            {
                let mut last_transient: Option<SmtpDeliveryOutcome> = None;
                for (exchange, addr) in routes {
                    let res = deliver_direct_to_addr(
                        *addr,
                        exchange,
                        exchange,
                        &self.config.ehlo_domain,
                        &entry.mail_from,
                        &entry.rcpt_to,
                        &entry.env_id,
                        raw,
                        true,
                        DEFAULT_SMTP_TIMEOUT,
                    )
                    .await;
                    match res {
                        SmtpDeliveryOutcome::Accepted { .. }
                        | SmtpDeliveryOutcome::PermanentFailure { .. } => return res,
                        SmtpDeliveryOutcome::TransientFailure { .. } => {
                            last_transient = Some(res);
                        }
                    }
                }
                return last_transient.unwrap_or_else(|| SmtpDeliveryOutcome::TransientFailure {
                    remote_host: Some(entry.rcpt_domain.clone()),
                    smtp_code: Some(451),
                    smtp_reply: format!(
                        "451 4.4.1 No reachable MX hosts for {}",
                        entry.rcpt_domain
                    ),
                });
            }
        }

        let targets = match self.mx_resolver.resolve_mx(&entry.rcpt_domain).await {
            MxLookupOutcome::Targets(t) => t,
            MxLookupOutcome::NullMx => {
                return SmtpDeliveryOutcome::PermanentFailure {
                    remote_host: Some(entry.rcpt_domain.clone()),
                    smtp_code: Some(550),
                    smtp_reply: format!(
                        "550 5.1.0 Domain {} does not accept mail (Null MX)",
                        entry.rcpt_domain
                    ),
                };
            }
            MxLookupOutcome::NxDomain(msg) => {
                return SmtpDeliveryOutcome::PermanentFailure {
                    remote_host: Some(entry.rcpt_domain.clone()),
                    smtp_code: Some(550),
                    smtp_reply: format!("550 5.1.2 {msg}"),
                };
            }
            MxLookupOutcome::TransientError(msg) => {
                return SmtpDeliveryOutcome::TransientFailure {
                    remote_host: Some(entry.rcpt_domain.clone()),
                    smtp_code: Some(451),
                    smtp_reply: format!("451 4.4.3 {msg}"),
                };
            }
        };

        let mut last_transient: Option<SmtpDeliveryOutcome> = None;
        let mut saw_ssrf_block = false;

        for target in targets {
            let ips = match self.mx_resolver.lookup_ips(&target.exchange).await {
                Ok(ips) => ips,
                Err((transient, msg)) => {
                    if transient {
                        last_transient = Some(SmtpDeliveryOutcome::TransientFailure {
                            remote_host: Some(target.exchange.clone()),
                            smtp_code: Some(451),
                            smtp_reply: format!("451 4.4.3 {msg}"),
                        });
                    }
                    continue;
                }
            };

            let valid_ips = match filter_ssrf_ips(&ips, self.config.allow_loopback_in_test) {
                Ok(v) => v,
                Err(_) => {
                    saw_ssrf_block = true;
                    continue;
                }
            };

            for ip in valid_ips {
                let addr = SocketAddr::new(ip, 25);
                let res = deliver_direct_to_addr(
                    addr,
                    &target.exchange,
                    &target.exchange,
                    &self.config.ehlo_domain,
                    &entry.mail_from,
                    &entry.rcpt_to,
                    &entry.env_id,
                    raw,
                    self.config.allow_loopback_in_test,
                    DEFAULT_SMTP_TIMEOUT,
                )
                .await;
                match res {
                    SmtpDeliveryOutcome::Accepted { .. }
                    | SmtpDeliveryOutcome::PermanentFailure { .. } => return res,
                    SmtpDeliveryOutcome::TransientFailure { .. } => {
                        last_transient = Some(res);
                    }
                }
            }
        }

        if let Some(err) = last_transient {
            return err;
        }
        if saw_ssrf_block {
            return SmtpDeliveryOutcome::PermanentFailure {
                remote_host: Some(entry.rcpt_domain.clone()),
                smtp_code: Some(550),
                smtp_reply:
                    "550 5.7.1 Outbound SMTP connection to private/loopback IP blocked by SSRF policy."
                        .to_string(),
            };
        }
        SmtpDeliveryOutcome::TransientFailure {
            remote_host: Some(entry.rcpt_domain.clone()),
            smtp_code: Some(451),
            smtp_reply: format!("451 4.4.1 No reachable MX hosts for {}", entry.rcpt_domain),
        }
    }

    async fn emit_dsn_for_entry(
        &self,
        entry: &OutboxEntry,
        action: DsnAction,
        status_code: &str,
        diagnostic: &str,
        dsn_idem_key: &str,
        now_ms: i64,
    ) -> Result<(), MailError> {
        let mut original_auto_submitted: Option<String> = None;
        let mut original_headers: Option<String> = None;
        if let Ok((raw, _)) = self.store.get_blob_raw(&entry.raw_blob_key).await {
            if let Ok(parsed) = parse_rfc5322(&raw, &self.mime) {
                original_auto_submitted = parsed.auto_submitted;
            }
            original_headers = extract_header_section(&raw);
        }

        let sender_domain = entry
            .mail_from
            .split('@')
            .nth(1)
            .filter(|d| !d.trim().is_empty())
            .unwrap_or(&self.config.ehlo_domain);
        let dsn_from = format!("mailer-daemon@{sender_domain}");

        let Some(dsn_bytes) = build_dsn(&DsnInput {
            reporting_mta: self.config.ehlo_domain.clone(),
            from_address: dsn_from,
            original_mail_from: entry.mail_from.clone(),
            original_auto_submitted,
            original_env_id: Some(entry.env_id.clone()),
            original_message_id: Some(entry.rfc_message_id.clone()),
            recipient: entry.rcpt_to.clone(),
            action,
            status_code: status_code.to_string(),
            diagnostic: diagnostic.to_string(),
            original_headers,
        })?
        else {
            return Ok(());
        };

        let sender_mbx = if let Some(ref mbx_id) = entry.mailbox_id {
            self.store
                .get_mailbox_by_id(&entry.workspace_id, mbx_id)
                .await?
        } else {
            self.store
                .resolve_alias(&entry.workspace_id, &entry.mail_from)
                .await?
        };

        let Some(mbx) = sender_mbx else {
            return Ok(());
        };
        if mbx.status != MailboxStatus::Active {
            return Ok(());
        }

        let ingest = self
            .store
            .ingest_message(IngestMessageInput {
                workspace_id: entry.workspace_id.clone(),
                mailbox_id: mbx.id.clone(),
                folder_role: Some(FolderRole::Inbox),
                folder_id: None,
                raw_bytes: dsn_bytes,
                idempotency_key: Some(dsn_idem_key.to_string()),
                received_at: now_ms,
                is_seen: false,
                is_flagged: false,
                is_draft: false,
                is_answered: false,
                ai_generated: false,
                label_ids: Vec::new(),
                limits: *self.mime,
            })
            .await?;

        if !ingest.duplicate {
            self.emit_arrived_and_modseq(LocalEventNotice {
                workspace_id: &entry.workspace_id,
                mailbox_id: &mbx.id,
                address: &mbx.address,
                message_id: &ingest.message_id,
                folder_id: &ingest.folder_id,
                received_at: now_ms,
                modseq: ingest.modseq,
                is_inbox: true,
            })
            .await;
        }
        Ok(())
    }
}

struct LocalEventNotice<'a> {
    workspace_id: &'a str,
    mailbox_id: &'a str,
    address: &'a str,
    message_id: &'a str,
    folder_id: &'a str,
    received_at: i64,
    modseq: i64,
    is_inbox: bool,
}

struct DispatchParams<'a> {
    workspace_id: &'a str,
    sender_mailbox_id: Option<&'a str>,
    send_id: &'a str,
    rfc_message_id: &'a str,
    env_id: &'a str,
    mail_from: &'a str,
    recipients: &'a [String],
    wire_raw: &'a [u8],
    ai_generated: bool,
    relay_override: Option<SmtpRelayConfig>,
    now_ms: i64,
}

fn env_id_for_send(send_id: &str) -> String {
    if Uuid::parse_str(send_id.trim()).is_ok() {
        send_id.trim().to_string()
    } else {
        Uuid::new_v4().to_string()
    }
}

async fn retry_sqlite_busy<T, F, Fut>(is_sqlite: bool, mut op: F) -> Result<T, MailError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, MailError>>,
{
    let max_attempts = if is_sqlite { 8 } else { 1 };
    let mut attempt = 0usize;
    loop {
        match op().await {
            Ok(v) => return Ok(v),
            Err(e)
                if is_sqlite
                    && attempt + 1 < max_attempts
                    && (e.message.contains("database is locked")
                        || e.message.contains("SQLITE_BUSY")) =>
            {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(10 * attempt as u64)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

fn parse_delivery_status(raw: &str) -> DeliveryStatus {
    match raw {
        "queued" => DeliveryStatus::Queued,
        "retrying" => DeliveryStatus::Retrying,
        "delivered" => DeliveryStatus::Delivered,
        "accepted" => DeliveryStatus::Accepted,
        "bounced" => DeliveryStatus::Bounced,
        "unavailable" => DeliveryStatus::Unavailable,
        _ => DeliveryStatus::Queued,
    }
}

fn parse_email_address(raw: &str) -> Result<EmailAddress, MailError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            "Email address must be non-empty.",
        ));
    }
    let (name, addr_str) = if let Some(lt) = trimmed.rfind('<') {
        if let Some(gt_rel) = trimmed[lt..].find('>') {
            let name_part = trimmed[..lt].trim().trim_matches('"').trim();
            let email_part = trimmed[lt + 1..lt + gt_rel].trim();
            (
                if name_part.is_empty() {
                    None
                } else {
                    Some(name_part.to_string())
                },
                email_part,
            )
        } else {
            (None, trimmed)
        }
    } else {
        (None, trimmed)
    };
    let clean = addr_str.trim().to_ascii_lowercase();
    let Some((local, domain)) = clean.split_once('@') else {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            format!("Invalid email address: {raw}"),
        ));
    };
    if local.is_empty() || domain.is_empty() || clean.contains(char::is_whitespace) {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            format!("Invalid email address: {raw}"),
        ));
    }
    Ok(EmailAddress { email: clean, name })
}

fn parse_email_address_list(items: &[String]) -> Result<Vec<EmailAddress>, MailError> {
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        out.push(parse_email_address(trimmed)?);
    }
    Ok(out)
}

fn collect_unique_emails(lists: &[&[EmailAddress]]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for list in lists {
        for addr in *list {
            let clean = addr.email.trim().to_ascii_lowercase();
            if seen.insert(clean.clone()) {
                out.push(clean);
            }
        }
    }
    out
}

/// Strips top-level `Bcc:` headers (including folded continuation lines) from raw RFC 5322 bytes
/// while leaving all other headers and the MIME body untouched.
pub fn strip_bcc_headers(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut pos = 0usize;
    let mut skipping_bcc = false;

    while pos < raw.len() {
        let line_end = raw[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| pos + rel + 1)
            .unwrap_or(raw.len());
        let line = &raw[pos..line_end];
        let trimmed_line = line
            .strip_suffix(b"\r\n")
            .or_else(|| line.strip_suffix(b"\n"))
            .unwrap_or(line);

        if trimmed_line.is_empty() {
            // Reached end of header section; copy blank line + entire body verbatim.
            out.extend_from_slice(&raw[pos..]);
            return out;
        }

        let is_continuation = matches!(trimmed_line.first(), Some(b' ' | b'\t'));
        if is_continuation {
            if !skipping_bcc {
                out.extend_from_slice(line);
            }
        } else {
            let is_bcc = trimmed_line
                .split(|&b| b == b':')
                .next()
                .is_some_and(|name| name.trim_ascii().eq_ignore_ascii_case(b"bcc"));
            skipping_bcc = is_bcc;
            if !skipping_bcc {
                out.extend_from_slice(line);
            }
        }
        pos = line_end;
    }

    out
}

fn extract_header_section(raw: &[u8]) -> Option<String> {
    let mut pos = 0usize;
    while pos < raw.len() {
        let line_end = raw[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| pos + rel + 1)
            .unwrap_or(raw.len());
        let line = &raw[pos..line_end];
        let trimmed = line
            .strip_suffix(b"\r\n")
            .or_else(|| line.strip_suffix(b"\n"))
            .unwrap_or(line);
        if trimmed.is_empty() {
            let cap = pos.min(4096);
            return Some(String::from_utf8_lossy(&raw[..cap]).into_owned());
        }
        pos = line_end;
    }
    None
}

fn extract_enhanced_status(reply: &str, default_code: &str) -> String {
    for token in reply.split_whitespace() {
        let clean = token.trim_matches(|c: char| !c.is_ascii_digit() && c != '.');
        let parts: Vec<&str> = clean.split('.').collect();
        if parts.len() == 3
            && matches!(parts[0], "2" | "4" | "5")
            && parts[1].len() <= 3
            && parts[2].len() <= 3
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        {
            return clean.to_string();
        }
    }
    default_code.to_string()
}

fn is_invalid_rfc2606_domain(domain: &str) -> bool {
    let normalized = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    normalized == "invalid" || normalized.ends_with(".invalid")
}
