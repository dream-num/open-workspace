//! Lane 2 crate: durable outbound MTA delivery queue (`FOR UPDATE SKIP LOCKED` + DB-clock leases),
//! MX/STARTTLS delivery, DKIM dual-selector rotation, SmartHost Relay mode, and RFC 3464 DSN generation.

pub mod config;
pub mod dkim;
pub mod mx;
pub mod smtp_client;
pub mod worker;

pub use config::{OutboxWorkerConfig, SmtpRelayConfig};
pub use dkim::DkimSigner;
pub use mx::{
    filter_ssrf_ips, is_forbidden_ssrf_ip, normalize_mx_records, MxLookupOutcome, MxTarget,
};
pub use smtp_client::{encode_xtext, SmtpDeliveryOutcome};
pub use worker::{strip_bcc_headers, OutboxWorker};

use rand::Rng;

/// Lease duration held by an outbound worker before another cluster node may reclaim a stalled entry.
pub const OUTBOX_LEASE_MS: i64 = 60_000;

/// Maximum lifetime of a queued outbound message before permanent expiration (72 hours).
pub const OUTBOX_MAX_TTL_MS: i64 = 72 * 60 * 60 * 1_000;

/// Default maximum concurrent outbound SMTP connections per destination MX domain.
pub const MAX_CONNECTIONS_PER_MX_DOMAIN: usize = 10;

/// Base exponential backoff ladder in seconds before applying jitter (1m -> 3m -> 10m -> 30m -> 1h -> 2h -> 4h -> 8h).
pub const RETRY_BACKOFF_SECS: &[u64] = &[60, 180, 600, 1_800, 3_600, 7_200, 14_400, 28_800];

/// Returns the base retry delay in milliseconds for a given 1-based failed attempt count.
pub fn base_retry_delay_ms(attempt_count: u32) -> i64 {
    let idx = (attempt_count.saturating_sub(1) as usize).min(RETRY_BACKOFF_SECS.len() - 1);
    (RETRY_BACKOFF_SECS[idx] * 1_000) as i64
}

/// Returns the retry delay in milliseconds with +/-15% jitter applied.
pub fn retry_delay_with_jitter_ms(attempt_count: u32) -> i64 {
    let base = base_retry_delay_ms(attempt_count);
    let factor = rand::thread_rng().gen_range(0.85_f64..=1.15_f64);
    ((base as f64) * factor).round() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_ladder_caps_at_eight_hours() {
        assert_eq!(base_retry_delay_ms(1), 60_000);
        assert_eq!(base_retry_delay_ms(2), 180_000);
        assert_eq!(base_retry_delay_ms(8), 28_800_000);
        assert_eq!(base_retry_delay_ms(20), 28_800_000);
    }

    #[test]
    fn retry_jitter_stays_within_fifteen_percent() {
        for attempt in 1..=10 {
            let base = base_retry_delay_ms(attempt);
            let min = (base as f64 * 0.85).floor() as i64;
            let max = (base as f64 * 1.15).ceil() as i64;
            for _ in 0..20 {
                let d = retry_delay_with_jitter_ms(attempt);
                assert!(
                    d >= min && d <= max,
                    "jittered delay {d} out of [{min}, {max}] for attempt {attempt}"
                );
            }
        }
    }
}
