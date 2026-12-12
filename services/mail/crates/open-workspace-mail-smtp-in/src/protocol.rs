//! Inbound SMTP (:25 / STARTTLS) connection loop, strict anti-smuggling `DATA` framing,
//! per-IP concurrency limit, line-length enforcement, and RFC 3207 STARTTLS upgrade.

use crate::proxy::read_proxy_v2_peer;
use crate::server::{InboundIngestInput, SmtpInServer};
use crate::{MAX_CONNECTIONS_PER_IP, MAX_RECIPIENTS_PER_TRANSACTION, MAX_SMTP_LINE_BYTES};
use open_workspace_mail_model::gateway::GatewayRouteEnvelope;
use open_workspace_mail_model::GatewayRouteRequest;
use smtp_proto::Request;
use std::collections::HashMap;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;
use tokio_rustls::server::TlsStream;
use tokio_rustls::TlsAcceptor;

/// Tracks concurrent inbound SMTP connections per peer IP address.
#[derive(Debug, Default)]
pub struct IpConnectionTracker {
    counts: Mutex<HashMap<IpAddr, usize>>,
}

impl IpConnectionTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn try_acquire(
        self: &Arc<Self>,
        ip: IpAddr,
        max_per_ip: usize,
    ) -> Option<IpConnectionGuard> {
        let mut guard = self.counts.lock().ok()?;
        let cur = guard.get(&ip).copied().unwrap_or(0);
        if cur >= max_per_ip {
            return None;
        }
        guard.insert(ip, cur + 1);
        Some(IpConnectionGuard {
            tracker: Arc::clone(self),
            ip,
        })
    }

    pub fn active_count(&self, ip: IpAddr) -> usize {
        self.counts
            .lock()
            .ok()
            .and_then(|g| g.get(&ip).copied())
            .unwrap_or(0)
    }
}

pub struct IpConnectionGuard {
    tracker: Arc<IpConnectionTracker>,
    ip: IpAddr,
}

impl Drop for IpConnectionGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.tracker.counts.lock() {
            if let Some(cnt) = guard.get_mut(&self.ip) {
                if *cnt <= 1 {
                    guard.remove(&self.ip);
                } else {
                    *cnt -= 1;
                }
            }
        }
    }
}

enum SmtpStream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for SmtpStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            SmtpStream::Plain(s) => Pin::new(s).poll_read(cx, buf),
            SmtpStream::Tls(s) => Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for SmtpStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            SmtpStream::Plain(s) => Pin::new(s).poll_write(cx, buf),
            SmtpStream::Tls(s) => Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            SmtpStream::Plain(s) => Pin::new(s).poll_flush(cx),
            SmtpStream::Tls(s) => Pin::new(s.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            SmtpStream::Plain(s) => Pin::new(s).poll_shutdown(cx),
            SmtpStream::Tls(s) => Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

struct LineStream {
    stream: SmtpStream,
    buf: Vec<u8>,
    pos: usize,
}

impl LineStream {
    fn new(stream: SmtpStream) -> Self {
        Self {
            stream,
            buf: Vec::with_capacity(4096),
            pos: 0,
        }
    }

    fn is_tls(&self) -> bool {
        matches!(self.stream, SmtpStream::Tls(_))
    }

    fn unconsumed_len(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    async fn read_byte(&mut self, timeout: Duration) -> std::io::Result<Option<u8>> {
        if self.pos < self.buf.len() {
            let b = self.buf[self.pos];
            self.pos += 1;
            if self.pos == self.buf.len() {
                self.buf.clear();
                self.pos = 0;
            }
            return Ok(Some(b));
        }
        self.buf.clear();
        self.pos = 0;
        let mut tmp = [0u8; 4096];
        let n = tokio::time::timeout(timeout, self.stream.read(&mut tmp))
            .await
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "read timeout"))??;
        if n == 0 {
            return Ok(None);
        }
        self.buf.extend_from_slice(&tmp[..n]);
        let b = self.buf[0];
        self.pos = 1;
        if self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        }
        Ok(Some(b))
    }

    /// Reads one SMTP command line ending in `\n`, enforcing `MAX_SMTP_LINE_BYTES`.
    async fn read_command_line(
        &mut self,
        timeout: Duration,
        max_len: usize,
    ) -> std::io::Result<CommandLineRead> {
        let mut line = Vec::with_capacity(256);
        let mut too_long = false;
        let max_drain = max_len + 65_536;
        let mut total_read = 0usize;

        loop {
            let Some(b) = self.read_byte(timeout).await? else {
                if line.is_empty() && !too_long {
                    return Ok(CommandLineRead::Eof);
                }
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "EOF before LF",
                ));
            };
            total_read += 1;
            if !too_long {
                line.push(b);
                if line.len() > max_len {
                    too_long = true;
                    line.clear();
                }
            }
            if b == b'\n' {
                if too_long {
                    return Ok(CommandLineRead::TooLong);
                }
                return Ok(CommandLineRead::Line(line));
            }
            if total_read > max_drain {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "Unbounded line without LF",
                ));
            }
        }
    }

    /// Reads SMTP `DATA` strictly until `\r\n.\r\n` (or `.\r\n` at byte 0), rejecting/ignoring
    /// bare `\n.\n` or `\r.\r` as body text so SMTP smuggling cannot terminate `DATA` early.
    async fn read_data_strict(
        &mut self,
        timeout: Duration,
        max_bytes: usize,
    ) -> std::io::Result<DataReadResult> {
        let mut body = Vec::with_capacity(8192);
        let mut current_line = Vec::with_capacity(1024);
        let mut oversized = false;
        let mut total_bytes = 0usize;
        let drain_cap = max_bytes.saturating_add(512 * 1024);

        loop {
            let Some(b) = self.read_byte(timeout).await? else {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "EOF during DATA before CRLF.CRLF",
                ));
            };
            total_bytes += 1;
            if total_bytes > drain_cap {
                return Ok(DataReadResult::OversizedFatal);
            }

            if current_line.len() < max_bytes + 4 && !oversized {
                current_line.push(b);
            } else {
                // Keep tracking only the last bytes needed to detect `\r\n` and `.\r\n`.
                oversized = true;
                if current_line.len() >= 8 {
                    current_line.drain(..current_line.len() - 4);
                }
                current_line.push(b);
            }

            // Strictly check ONLY `\r\n` as the SMTP line terminator!
            // Bare `\n` or bare `\r` is NEVER treated as a line break for `.` termination.
            if current_line.ends_with(b"\r\n") {
                if current_line == b".\r\n" {
                    if oversized {
                        return Ok(DataReadResult::Oversized);
                    }
                    return Ok(DataReadResult::Ok(body));
                }

                if !oversized {
                    // RFC 5321 §4.5.2 dot-unstuffing for lines starting with `.`.
                    let slice = if current_line.starts_with(b".") {
                        &current_line[1..]
                    } else {
                        &current_line[..]
                    };
                    if body.len().saturating_add(slice.len()) > max_bytes {
                        oversized = true;
                        body.clear();
                    } else {
                        body.extend_from_slice(slice);
                    }
                }
                current_line.clear();
            }
        }
    }

    async fn write_reply(&mut self, msg: &str) -> std::io::Result<()> {
        self.stream.write_all(msg.as_bytes()).await?;
        self.stream.flush().await
    }
}

enum CommandLineRead {
    Line(Vec<u8>),
    TooLong,
    Eof,
}

enum DataReadResult {
    Ok(Vec<u8>),
    Oversized,
    OversizedFatal,
}

struct SessionState {
    helo_domain: Option<String>,
    mail_from: Option<String>,
    recipients: Vec<(String, GatewayRouteEnvelope)>,
    error_count: u32,
}

impl SessionState {
    fn new() -> Self {
        Self {
            helo_domain: None,
            mail_from: None,
            recipients: Vec::new(),
            error_count: 0,
        }
    }

    fn reset_transaction(&mut self) {
        self.mail_from = None;
        self.recipients.clear();
    }

    fn reset_tls(&mut self) {
        self.helo_domain = None;
        self.reset_transaction();
    }
}

pub async fn handle_connection(server: Arc<SmtpInServer>, mut tcp: TcpStream, socket_peer: IpAddr) {
    let config = server.config();
    let peer_ip = if config.proxy_protocol {
        match read_proxy_v2_peer(&mut tcp, socket_peer, config.command_timeout).await {
            Ok(ip) => ip,
            Err(err) => {
                tracing::warn!(%socket_peer, error = %err, "Dropping inbound SMTP connection: invalid PROXY v2 header");
                return;
            }
        }
    } else {
        socket_peer
    };

    let Some(_conn_guard) = server
        .ip_tracker()
        .try_acquire(peer_ip, MAX_CONNECTIONS_PER_IP)
    else {
        let _ = tcp
            .write_all(b"421 4.7.0 Too many concurrent connections from your IP\r\n")
            .await;
        let _ = tcp.shutdown().await;
        return;
    };

    let mut io = LineStream::new(SmtpStream::Plain(tcp));
    let banner = format!(
        "220 {} ESMTP open-workspace-mail ready\r\n",
        config.ehlo_domain
    );
    if io.write_reply(&banner).await.is_err() {
        return;
    }

    let mut state = SessionState::new();

    loop {
        let timeout = if state.mail_from.is_some() {
            config.command_timeout
        } else {
            config.connection_idle_timeout
        };

        let line = match io.read_command_line(timeout, MAX_SMTP_LINE_BYTES).await {
            Ok(CommandLineRead::Line(l)) => l,
            Ok(CommandLineRead::TooLong) => {
                state.error_count += 1;
                if io.write_reply("500 5.5.2 Line too long\r\n").await.is_err() {
                    return;
                }
                if state.error_count >= config.max_unauth_errors {
                    let _ = io
                        .write_reply("421 4.7.0 Too many errors, closing transmission channel\r\n")
                        .await;
                    return;
                }
                continue;
            }
            Ok(CommandLineRead::Eof) => return,
            Err(_) => {
                let _ = io
                    .write_reply("421 4.4.2 Connection timeout or read failure\r\n")
                    .await;
                return;
            }
        };

        let parsed = match Request::parse(&mut line.iter()) {
            Ok(req) => req.into_owned(),
            Err(_) => {
                state.error_count += 1;
                if io
                    .write_reply("500 5.5.1 Syntax error or unrecognized command\r\n")
                    .await
                    .is_err()
                {
                    return;
                }
                if state.error_count >= config.max_unauth_errors {
                    let _ = io
                        .write_reply("421 4.7.0 Too many errors, closing transmission channel\r\n")
                        .await;
                    return;
                }
                continue;
            }
        };

        match parsed {
            Request::Ehlo { host } => {
                state.helo_domain = Some(host.clone());
                state.reset_transaction();
                let mut reply = format!(
                    "250-{} greets {}\r\n250-SIZE {}\r\n250-8BITMIME\r\n250-SMTPUTF8\r\n250-ENHANCEDSTATUSCODES\r\n250-PIPELINING\r\n",
                    config.ehlo_domain, host, config.max_message_bytes
                );
                if !io.is_tls() && config.tls.is_some() {
                    reply.push_str("250-STARTTLS\r\n");
                }
                reply.push_str("250 DSN\r\n");
                if io.write_reply(&reply).await.is_err() {
                    return;
                }
            }
            Request::Helo { host } => {
                state.helo_domain = Some(host.clone());
                state.reset_transaction();
                let reply = format!("250 {} greets {}\r\n", config.ehlo_domain, host);
                if io.write_reply(&reply).await.is_err() {
                    return;
                }
            }
            Request::StartTls => {
                let Some(ref tls_cfg) = config.tls else {
                    state.error_count += 1;
                    if io
                        .write_reply("502 5.5.1 STARTTLS not available\r\n")
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                };
                if io.is_tls() {
                    state.error_count += 1;
                    if io
                        .write_reply("503 5.5.1 TLS already active\r\n")
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                }
                // Guard against RFC 3207 pipelined plaintext injection before TLS handshake.
                if io.unconsumed_len() > 0 {
                    let _ = io
                        .write_reply("501 5.5.4 Unexpected pipelined data before STARTTLS\r\n")
                        .await;
                    return;
                }
                if io
                    .write_reply("220 2.0.0 Ready to start TLS\r\n")
                    .await
                    .is_err()
                {
                    return;
                }
                let tcp_inner = match io.stream {
                    SmtpStream::Plain(s) => s,
                    SmtpStream::Tls(_) => return,
                };
                let acceptor = TlsAcceptor::from(Arc::clone(tls_cfg));
                match tokio::time::timeout(config.command_timeout, acceptor.accept(tcp_inner)).await
                {
                    Ok(Ok(tls_stream)) => {
                        io = LineStream::new(SmtpStream::Tls(Box::new(tls_stream)));
                        state.reset_tls();
                    }
                    _ => return,
                }
            }
            Request::Mail { from } => {
                if state.helo_domain.is_none() {
                    state.error_count += 1;
                    if io
                        .write_reply("503 5.5.1 Send EHLO/HELO first\r\n")
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                }
                if state.mail_from.is_some() {
                    state.error_count += 1;
                    if io
                        .write_reply("503 5.5.1 Nested MAIL command\r\n")
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                }
                if from.size > config.max_message_bytes {
                    if io
                        .write_reply(
                            "552 5.3.4 Message size exceeds fixed maximum message size\r\n",
                        )
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                }
                state.mail_from = Some(from.address.trim().to_ascii_lowercase());
                state.recipients.clear();
                if io.write_reply("250 2.1.0 Ok\r\n").await.is_err() {
                    return;
                }
            }
            Request::Rcpt { to } => {
                let Some(ref mail_from) = state.mail_from else {
                    state.error_count += 1;
                    if io
                        .write_reply("503 5.5.1 Need MAIL command\r\n")
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                };

                let max_rcpt = config.max_recipients.min(MAX_RECIPIENTS_PER_TRANSACTION);
                if state.recipients.len() >= max_rcpt {
                    if io
                        .write_reply("452 4.5.3 Too many recipients\r\n")
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                }

                let rcpt_addr = to.address.trim().to_ascii_lowercase();
                if rcpt_addr.is_empty() || !rcpt_addr.contains('@') {
                    state.error_count += 1;
                    if io
                        .write_reply("553 5.1.3 Invalid recipient address\r\n")
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                }

                // Zero Open Relay: every RCPT TO must be explicitly authorized by gateway.route.
                let route_res = server
                    .gateway()
                    .route(&GatewayRouteRequest {
                        address: rcpt_addr.clone(),
                        sender_ip: peer_ip.to_string(),
                        mail_from: mail_from.clone(),
                    })
                    .await;

                match route_res {
                    Ok(env) => match env.route.action.as_str() {
                        "accept" | "quarantine" => {
                            state.recipients.push((rcpt_addr, env));
                            if io.write_reply("250 2.1.5 Ok\r\n").await.is_err() {
                                return;
                            }
                        }
                        "tempfail" => {
                            let code = env.route.smtp_code.unwrap_or(451);
                            let line = format!("{code} 4.3.0 Temporary routing failure\r\n");
                            if io.write_reply(&line).await.is_err() {
                                return;
                            }
                        }
                        _ => {
                            state.error_count += 1;
                            let code = env.route.smtp_code.unwrap_or(550);
                            let line =
                                format!("{code} 5.7.1 Relay access denied or user unknown\r\n");
                            if io.write_reply(&line).await.is_err() {
                                return;
                            }
                            if state.error_count >= config.max_unauth_errors {
                                let _ = io
                                    .write_reply(
                                        "421 4.7.0 Too many errors, closing transmission channel\r\n",
                                    )
                                    .await;
                                return;
                            }
                        }
                    },
                    Err(_) => {
                        if io
                            .write_reply("451 4.3.0 Routing service temporarily unavailable\r\n")
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                }
            }
            Request::Data => {
                if state.mail_from.is_none() || state.recipients.is_empty() {
                    state.error_count += 1;
                    if io
                        .write_reply("503 5.5.1 Need MAIL and RCPT before DATA\r\n")
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                }
                if io
                    .write_reply("354 End data with <CR><LF>.<CR><LF>\r\n")
                    .await
                    .is_err()
                {
                    return;
                }

                let raw_bytes = match io
                    .read_data_strict(config.command_timeout, config.max_message_bytes)
                    .await
                {
                    Ok(DataReadResult::Ok(bytes)) => bytes,
                    Ok(DataReadResult::Oversized) => {
                        state.reset_transaction();
                        if io
                            .write_reply(
                                "552 5.3.4 Message size exceeds fixed maximum message size\r\n",
                            )
                            .await
                            .is_err()
                        {
                            return;
                        }
                        continue;
                    }
                    Ok(DataReadResult::OversizedFatal) => {
                        let _ = io
                            .write_reply(
                                "552 5.3.4 Message size vastly exceeds limit, closing connection\r\n",
                            )
                            .await;
                        return;
                    }
                    Err(_) => {
                        let _ = io
                            .write_reply("421 4.4.2 Connection lost or timed out during DATA\r\n")
                            .await;
                        return;
                    }
                };

                let mail_from = state.mail_from.clone().unwrap_or_default();
                let helo = state.helo_domain.clone();
                let rcpts = std::mem::take(&mut state.recipients);
                state.reset_transaction();

                let mut any_accepted = false;
                let mut first_error: Option<(u16, String, String)> = None;

                for (rcpt_addr, route_env) in rcpts {
                    let res = server
                        .ingest_inbound_detailed(InboundIngestInput {
                            workspace_id: route_env.route.workspace_id.clone(),
                            address: rcpt_addr,
                            raw_bytes: raw_bytes.clone(),
                            sender_ip: Some(peer_ip),
                            helo_domain: helo.clone(),
                            mail_from: Some(mail_from.clone()),
                            pre_resolved_route: Some(route_env),
                            skip_auth_checks: false,
                        })
                        .await;
                    if res.accepted {
                        any_accepted = true;
                    } else if first_error.is_none() {
                        first_error = Some((
                            res.smtp_code,
                            res.enhanced_code,
                            res.reason.unwrap_or_else(|| "Rejected".to_string()),
                        ));
                    }
                }

                let reply = if any_accepted {
                    "250 2.0.0 Ok: queued/delivered\r\n".to_string()
                } else if let Some((code, enh, reason)) = first_error {
                    let safe_reason = reason.replace(['\r', '\n'], " ");
                    format!("{code} {enh} {safe_reason}\r\n")
                } else {
                    "550 5.7.1 Message rejected\r\n".to_string()
                };
                if io.write_reply(&reply).await.is_err() {
                    return;
                }
            }
            Request::Rset => {
                state.reset_transaction();
                if io.write_reply("250 2.0.0 Ok\r\n").await.is_err() {
                    return;
                }
            }
            Request::Noop { .. } => {
                if io.write_reply("250 2.0.0 Ok\r\n").await.is_err() {
                    return;
                }
            }
            Request::Vrfy { .. } => {
                if io
                    .write_reply("252 2.1.5 Cannot VRFY user, but will accept message and attempt delivery\r\n")
                    .await
                    .is_err()
                {
                    return;
                }
            }
            Request::Help { .. } => {
                if io
                    .write_reply(
                        "214 2.0.0 Supported: EHLO HELO STARTTLS MAIL RCPT DATA RSET NOOP QUIT\r\n",
                    )
                    .await
                    .is_err()
                {
                    return;
                }
            }
            Request::Quit => {
                let _ = io.write_reply("221 2.0.0 Bye\r\n").await;
                return;
            }
            _ => {
                state.error_count += 1;
                if io
                    .write_reply("502 5.5.1 Command not implemented\r\n")
                    .await
                    .is_err()
                {
                    return;
                }
                if state.error_count >= config.max_unauth_errors {
                    let _ = io
                        .write_reply("421 4.7.0 Too many errors, closing transmission channel\r\n")
                        .await;
                    return;
                }
            }
        }
    }
}
