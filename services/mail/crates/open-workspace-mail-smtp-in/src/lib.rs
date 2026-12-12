//! Lane 3 crate: public inbound SMTP (:25 / STARTTLS), PROXY Protocol v2 client IP extraction,
//! SPF/DKIM/DMARC/ARC verification, DNSBL, anti-smuggling framing, and optional Rspamd/ClamAV hooks.

pub mod dns;
pub mod protocol;
pub mod proxy;
pub mod security;
pub mod server;

#[cfg(test)]
mod tests;

pub use dns::{
    AuthVerifySummary, DmarcPolicyAction, DnsResolver, HickoryDnsResolver, MockDnsResolver,
};
pub use security::{
    contains_eicar_bytes, is_dangerous_executable_filename, RspamdFailMode, DANGEROUS_EXTENSIONS,
    EICAR_TEST_SIGNATURE, GTUBE_SPAM_SIGNATURE,
};
pub use server::{InboundIngestDetailed, InboundIngestInput, SmtpInConfig, SmtpInServer};

/// Default maximum inbound message size (50 MiB, matching BP22 security policy).
pub const DEFAULT_MAX_MESSAGE_BYTES: usize = 50 * 1024 * 1024;

/// Maximum RCPT TO addresses accepted within a single inbound SMTP transaction.
pub const MAX_RECIPIENTS_PER_TRANSACTION: usize = 100;

/// Maximum concurrent inbound connections accepted from a single peer IP.
pub const MAX_CONNECTIONS_PER_IP: usize = 20;

/// Maximum RFC 5321 SMTP command line length in bytes.
pub const MAX_SMTP_LINE_BYTES: usize = 1_000;

/// RFC 3834 check: returns true if an inbound message must NOT trigger automatic vacation replies.
pub fn suppresses_auto_reply(
    mail_from: &str,
    auto_submitted: Option<&str>,
    precedence: Option<&str>,
    has_list_unsubscribe: bool,
) -> bool {
    if mail_from.trim().is_empty() || mail_from.trim() == "<>" {
        return true;
    }
    if has_list_unsubscribe {
        return true;
    }
    if let Some(val) = auto_submitted {
        let lower = val.trim().to_ascii_lowercase();
        if !lower.is_empty() && lower != "no" {
            return true;
        }
    }
    if let Some(val) = precedence {
        let lower = val.trim().to_ascii_lowercase();
        if matches!(lower.as_str(), "bulk" | "list" | "junk") {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod lane0_tests {
    use super::*;

    #[test]
    fn enforces_rfc3834_auto_reply_suppression() {
        assert!(suppresses_auto_reply("", None, None, false));
        assert!(suppresses_auto_reply(
            "a@example.com",
            Some("auto-generated"),
            None,
            false
        ));
        assert!(suppresses_auto_reply(
            "a@example.com",
            None,
            Some("bulk"),
            false
        ));
        assert!(suppresses_auto_reply("a@example.com", None, None, true));
        assert!(!suppresses_auto_reply(
            "a@example.com",
            Some("no"),
            None,
            false
        ));
    }
}
