use crate::config::SmtpRelayConfig;
use mail_send::smtp::tls::build_tls_connector;
use mail_send::{Credentials, SmtpClient};
use smtp_proto::{EhloResponse, Response, EXT_8BIT_MIME, EXT_DSN, EXT_SMTP_UTF8, EXT_START_TLS};
use std::net::SocketAddr;
use std::sync::Once;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;

use mail_send::smtp::message::Parameters;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmtpDeliveryOutcome {
    Accepted {
        remote_host: String,
        smtp_code: i32,
        smtp_reply: String,
    },
    TransientFailure {
        remote_host: Option<String>,
        smtp_code: Option<i32>,
        smtp_reply: String,
    },
    PermanentFailure {
        remote_host: Option<String>,
        smtp_code: Option<i32>,
        smtp_reply: String,
    },
}

/// Encodes an `ENVID` value using RFC 3461 `xtext` rules.
pub fn encode_xtext(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.as_bytes() {
        if (0x21..=0x7E).contains(byte) && *byte != b'+' && *byte != b'=' {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("+{byte:02X}"));
        }
    }
    out
}

fn format_smtp_reply(resp: &Response<String>) -> String {
    let esc_bytes = resp.esc;
    let esc_valid = esc_bytes.iter().all(|b| b.is_ascii_digit());
    let msg = resp.message.trim();
    if esc_valid && esc_bytes != *b"000" {
        let esc = format!(
            "{}.{}.{}",
            esc_bytes[0] as char, esc_bytes[1] as char, esc_bytes[2] as char
        );
        if msg.is_empty() {
            format!("{} {esc}", resp.code)
        } else if msg.starts_with(&esc) {
            format!("{} {msg}", resp.code)
        } else {
            format!("{} {esc} {msg}", resp.code)
        }
    } else if msg.is_empty() {
        resp.code.to_string()
    } else {
        format!("{} {msg}", resp.code)
    }
}

fn normalize_envelope_from(mail_from: &str) -> &str {
    let trimmed = mail_from.trim();
    if trimmed == "<>" {
        ""
    } else {
        trimmed.trim_start_matches('<').trim_end_matches('>')
    }
}

fn normalize_envelope_rcpt(rcpt_to: &str) -> &str {
    rcpt_to.trim().trim_start_matches('<').trim_end_matches('>')
}

fn build_mail_from_params(
    ehlo: &EhloResponse<String>,
    env_id: &str,
    mail_from: &str,
    rcpt_to: &str,
    raw: &[u8],
) -> Vec<(String, Option<String>)> {
    let mut params = Vec::new();
    if (ehlo.capabilities & EXT_DSN) != 0 && !env_id.trim().is_empty() {
        params.push(("ENVID".to_string(), Some(encode_xtext(env_id.trim()))));
    }
    if (ehlo.capabilities & EXT_8BIT_MIME) != 0 && raw.iter().any(|&b| b >= 0x80) {
        params.push(("BODY".to_string(), Some("8BITMIME".to_string())));
    }
    if (ehlo.capabilities & EXT_SMTP_UTF8) != 0 && (!mail_from.is_ascii() || !rcpt_to.is_ascii()) {
        params.push(("SMTPUTF8".to_string(), None));
    }
    params
}

fn classify_smtp_error(remote_host: &str, err: mail_send::Error) -> SmtpDeliveryOutcome {
    match err {
        mail_send::Error::UnexpectedReply(resp) | mail_send::Error::AuthenticationFailed(resp) => {
            let code = resp.code as i32;
            let reply = format_smtp_reply(&resp);
            if (500..=599).contains(&code) {
                SmtpDeliveryOutcome::PermanentFailure {
                    remote_host: Some(remote_host.to_string()),
                    smtp_code: Some(code),
                    smtp_reply: reply,
                }
            } else {
                SmtpDeliveryOutcome::TransientFailure {
                    remote_host: Some(remote_host.to_string()),
                    smtp_code: Some(code),
                    smtp_reply: reply,
                }
            }
        }
        other => SmtpDeliveryOutcome::TransientFailure {
            remote_host: Some(remote_host.to_string()),
            smtp_code: Some(421),
            smtp_reply: format!("421 4.4.2 {other}"),
        },
    }
}

async fn send_transaction<S: AsyncRead + AsyncWrite + Unpin>(
    mut client: SmtpClient<S>,
    ehlo: &EhloResponse<String>,
    remote_host: &str,
    mail_from: &str,
    rcpt_to: &str,
    env_id: &str,
    raw: &[u8],
) -> SmtpDeliveryOutcome {
    let env_from = normalize_envelope_from(mail_from);
    let env_rcpt = normalize_envelope_rcpt(rcpt_to);
    let param_pairs = build_mail_from_params(ehlo, env_id, env_from, env_rcpt, raw);
    let mut mail_params = Parameters::new();
    for (k, v) in &param_pairs {
        match v {
            Some(val) => {
                mail_params.add((k.as_str(), val.as_str()));
            }
            None => {
                mail_params.add(k.as_str());
            }
        }
    }

    if let Err(e) = client.mail_from(env_from, &mail_params).await {
        let _ = client.quit().await;
        return classify_smtp_error(remote_host, e);
    }

    let rcpt_params = Parameters::new();
    if let Err(e) = client.rcpt_to(env_rcpt, &rcpt_params).await {
        let _ = client.quit().await;
        return classify_smtp_error(remote_host, e);
    }

    match client.data(raw).await {
        Ok(resp) => {
            let code = resp.code as i32;
            let reply = format_smtp_reply(&resp);
            let _ = client.quit().await;
            SmtpDeliveryOutcome::Accepted {
                remote_host: remote_host.to_string(),
                smtp_code: code,
                smtp_reply: reply,
            }
        }
        Err(e) => {
            let _ = client.quit().await;
            classify_smtp_error(remote_host, e)
        }
    }
}

fn ensure_rustls_provider() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

fn smtp_tls_connector(allow_invalid_certs: bool) -> Result<tokio_rustls::TlsConnector, String> {
    ensure_rustls_provider();
    build_tls_connector(allow_invalid_certs)
}

fn ensure_positive_greeting(resp: Response<String>) -> mail_send::Result<()> {
    if (200..=299).contains(&resp.code) {
        Ok(())
    } else {
        Err(mail_send::Error::UnexpectedReply(resp))
    }
}

/// Delivers a message directly to `peer_addr` using opportunistic STARTTLS.
#[allow(clippy::too_many_arguments)]
pub async fn deliver_direct_to_addr(
    peer_addr: SocketAddr,
    tls_hostname: &str,
    remote_label: &str,
    ehlo_domain: &str,
    mail_from: &str,
    rcpt_to: &str,
    env_id: &str,
    raw: &[u8],
    allow_invalid_certs: bool,
    timeout: Duration,
) -> SmtpDeliveryOutcome {
    let stream = match tokio::time::timeout(timeout, TcpStream::connect(peer_addr)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            return SmtpDeliveryOutcome::TransientFailure {
                remote_host: Some(remote_label.to_string()),
                smtp_code: Some(421),
                smtp_reply: format!("421 4.4.1 TCP connect to {peer_addr} failed: {e}"),
            };
        }
        Err(_) => {
            return SmtpDeliveryOutcome::TransientFailure {
                remote_host: Some(remote_label.to_string()),
                smtp_code: Some(421),
                smtp_reply: format!("421 4.4.1 TCP connect to {peer_addr} timed out"),
            };
        }
    };

    let mut client = SmtpClient { stream, timeout };
    let greeting = match client.read().await {
        Ok(r) => r,
        Err(e) => return classify_smtp_error(remote_label, e),
    };
    if let Err(e) = ensure_positive_greeting(greeting) {
        let _ = client.quit().await;
        return classify_smtp_error(remote_label, e);
    }

    let ehlo = match client.ehlo(ehlo_domain).await {
        Ok(resp) => resp,
        Err(e) => {
            let _ = client.quit().await;
            return classify_smtp_error(remote_label, e);
        }
    };

    if (ehlo.capabilities & EXT_START_TLS) != 0 {
        let connector = match smtp_tls_connector(allow_invalid_certs) {
            Ok(c) => c,
            Err(e) => {
                return SmtpDeliveryOutcome::TransientFailure {
                    remote_host: Some(remote_label.to_string()),
                    smtp_code: Some(421),
                    smtp_reply: format!("421 4.7.5 TLS connector error: {e}"),
                };
            }
        };
        match client.start_tls(&connector, tls_hostname).await {
            Ok(mut tls_client) => {
                let tls_ehlo = match tls_client.ehlo(ehlo_domain).await {
                    Ok(resp) => resp,
                    Err(e) => {
                        let _ = tls_client.quit().await;
                        return classify_smtp_error(remote_label, e);
                    }
                };
                return send_transaction(
                    tls_client,
                    &tls_ehlo,
                    remote_label,
                    mail_from,
                    rcpt_to,
                    env_id,
                    raw,
                )
                .await;
            }
            Err(e) => {
                // Opportunistic STARTTLS (RFC 7435): if TLS negotiation fails in non-test mode,
                // fall back once to plaintext; otherwise report transient TLS failure.
                if !allow_invalid_certs && matches!(e, mail_send::Error::Tls(_)) {
                    return deliver_plain_no_starttls(
                        peer_addr,
                        remote_label,
                        ehlo_domain,
                        mail_from,
                        rcpt_to,
                        env_id,
                        raw,
                        timeout,
                    )
                    .await;
                }
                return classify_smtp_error(remote_label, e);
            }
        }
    }

    send_transaction(client, &ehlo, remote_label, mail_from, rcpt_to, env_id, raw).await
}

#[allow(clippy::too_many_arguments)]
async fn deliver_plain_no_starttls(
    peer_addr: SocketAddr,
    remote_label: &str,
    ehlo_domain: &str,
    mail_from: &str,
    rcpt_to: &str,
    env_id: &str,
    raw: &[u8],
    timeout: Duration,
) -> SmtpDeliveryOutcome {
    let stream = match tokio::time::timeout(timeout, TcpStream::connect(peer_addr)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            return SmtpDeliveryOutcome::TransientFailure {
                remote_host: Some(remote_label.to_string()),
                smtp_code: Some(421),
                smtp_reply: format!("421 4.4.1 TCP connect to {peer_addr} failed: {e}"),
            };
        }
        Err(_) => {
            return SmtpDeliveryOutcome::TransientFailure {
                remote_host: Some(remote_label.to_string()),
                smtp_code: Some(421),
                smtp_reply: format!("421 4.4.1 TCP connect to {peer_addr} timed out"),
            };
        }
    };
    let mut client = SmtpClient { stream, timeout };
    let greeting = match client.read().await {
        Ok(r) => r,
        Err(e) => return classify_smtp_error(remote_label, e),
    };
    if let Err(e) = ensure_positive_greeting(greeting) {
        let _ = client.quit().await;
        return classify_smtp_error(remote_label, e);
    }
    let ehlo = match client.ehlo(ehlo_domain).await {
        Ok(resp) => resp,
        Err(e) => {
            let _ = client.quit().await;
            return classify_smtp_error(remote_label, e);
        }
    };
    send_transaction(client, &ehlo, remote_label, mail_from, rcpt_to, env_id, raw).await
}

/// Delivers a message via a configured SmartHost / SMTP Relay.
#[allow(clippy::too_many_arguments)]
pub async fn deliver_via_relay(
    peer_addr: SocketAddr,
    relay: &SmtpRelayConfig,
    ehlo_domain: &str,
    mail_from: &str,
    rcpt_to: &str,
    env_id: &str,
    raw: &[u8],
    allow_invalid_certs: bool,
    timeout: Duration,
) -> SmtpDeliveryOutcome {
    let remote_label = format!("{}:{}", relay.host, relay.port);
    let stream = match tokio::time::timeout(timeout, TcpStream::connect(peer_addr)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            return SmtpDeliveryOutcome::TransientFailure {
                remote_host: Some(remote_label),
                smtp_code: Some(421),
                smtp_reply: format!("421 4.4.1 Relay connect failed: {e}"),
            };
        }
        Err(_) => {
            return SmtpDeliveryOutcome::TransientFailure {
                remote_host: Some(remote_label),
                smtp_code: Some(421),
                smtp_reply: "421 4.4.1 Relay connect timed out".to_string(),
            };
        }
    };

    let security = relay.security.trim().to_ascii_lowercase();
    let client = SmtpClient { stream, timeout };

    match security.as_str() {
        "tls" | "smtps" | "implicit" => {
            let connector = match smtp_tls_connector(allow_invalid_certs) {
                Ok(c) => c,
                Err(e) => {
                    return SmtpDeliveryOutcome::TransientFailure {
                        remote_host: Some(remote_label),
                        smtp_code: Some(421),
                        smtp_reply: format!("421 4.7.5 TLS connector error: {e}"),
                    };
                }
            };
            let mut tls_client = match client.into_tls(&connector, relay.host.trim()).await {
                Ok(c) => c,
                Err(e) => return classify_smtp_error(&remote_label, e),
            };
            let greeting = match tls_client.read().await {
                Ok(r) => r,
                Err(e) => return classify_smtp_error(&remote_label, e),
            };
            if let Err(e) = ensure_positive_greeting(greeting) {
                let _ = tls_client.quit().await;
                return classify_smtp_error(&remote_label, e);
            }
            let ehlo = match tls_client.ehlo(ehlo_domain).await {
                Ok(r) => r,
                Err(e) => {
                    let _ = tls_client.quit().await;
                    return classify_smtp_error(&remote_label, e);
                }
            };
            if let Some(ref user) = relay.user {
                if !user.is_empty() {
                    let creds =
                        Credentials::new(user.as_str(), relay.secret.as_deref().unwrap_or(""));
                    if let Err(e) = tls_client.authenticate(&creds, &ehlo).await {
                        let _ = tls_client.quit().await;
                        return classify_smtp_error(&remote_label, e);
                    }
                }
            }
            send_transaction(
                tls_client,
                &ehlo,
                &remote_label,
                mail_from,
                rcpt_to,
                env_id,
                raw,
            )
            .await
        }
        "none" | "plain" => {
            let mut plain_client = client;
            let greeting = match plain_client.read().await {
                Ok(r) => r,
                Err(e) => return classify_smtp_error(&remote_label, e),
            };
            if let Err(e) = ensure_positive_greeting(greeting) {
                let _ = plain_client.quit().await;
                return classify_smtp_error(&remote_label, e);
            }
            let ehlo = match plain_client.ehlo(ehlo_domain).await {
                Ok(r) => r,
                Err(e) => {
                    let _ = plain_client.quit().await;
                    return classify_smtp_error(&remote_label, e);
                }
            };
            if let Some(ref user) = relay.user {
                if !user.is_empty() {
                    let creds =
                        Credentials::new(user.as_str(), relay.secret.as_deref().unwrap_or(""));
                    if let Err(e) = plain_client.authenticate(&creds, &ehlo).await {
                        let _ = plain_client.quit().await;
                        return classify_smtp_error(&remote_label, e);
                    }
                }
            }
            send_transaction(
                plain_client,
                &ehlo,
                &remote_label,
                mail_from,
                rcpt_to,
                env_id,
                raw,
            )
            .await
        }
        _ => {
            // Default: required STARTTLS (RFC 3207 / port 587).
            let mut plain_client = client;
            let greeting = match plain_client.read().await {
                Ok(r) => r,
                Err(e) => return classify_smtp_error(&remote_label, e),
            };
            if let Err(e) = ensure_positive_greeting(greeting) {
                let _ = plain_client.quit().await;
                return classify_smtp_error(&remote_label, e);
            }
            let ehlo = match plain_client.ehlo(ehlo_domain).await {
                Ok(r) => r,
                Err(e) => {
                    let _ = plain_client.quit().await;
                    return classify_smtp_error(&remote_label, e);
                }
            };
            if (ehlo.capabilities & EXT_START_TLS) == 0 {
                let _ = plain_client.quit().await;
                return SmtpDeliveryOutcome::TransientFailure {
                    remote_host: Some(remote_label),
                    smtp_code: Some(454),
                    smtp_reply: "454 4.7.0 Relay does not advertise STARTTLS".to_string(),
                };
            }
            let connector = match smtp_tls_connector(allow_invalid_certs) {
                Ok(c) => c,
                Err(e) => {
                    return SmtpDeliveryOutcome::TransientFailure {
                        remote_host: Some(remote_label),
                        smtp_code: Some(421),
                        smtp_reply: format!("421 4.7.5 TLS connector error: {e}"),
                    };
                }
            };
            let mut tls_client = match plain_client.start_tls(&connector, relay.host.trim()).await {
                Ok(c) => c,
                Err(e) => return classify_smtp_error(&remote_label, e),
            };
            let tls_ehlo = match tls_client.ehlo(ehlo_domain).await {
                Ok(r) => r,
                Err(e) => {
                    let _ = tls_client.quit().await;
                    return classify_smtp_error(&remote_label, e);
                }
            };
            if let Some(ref user) = relay.user {
                if !user.is_empty() {
                    let creds =
                        Credentials::new(user.as_str(), relay.secret.as_deref().unwrap_or(""));
                    if let Err(e) = tls_client.authenticate(&creds, &tls_ehlo).await {
                        let _ = tls_client.quit().await;
                        return classify_smtp_error(&remote_label, e);
                    }
                }
            }
            send_transaction(
                tls_client,
                &tls_ehlo,
                &remote_label,
                mail_from,
                rcpt_to,
                env_id,
                raw,
            )
            .await
        }
    }
}
