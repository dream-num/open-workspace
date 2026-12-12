//! Event sink and MX rate limiter traits decoupled from cluster transport.

use crate::{bus, MailError};
use async_trait::async_trait;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[async_trait]
pub trait MailEventSink: Send + Sync {
    async fn publish_arrived(
        &self,
        workspace_id: &str,
        event: &bus::ArrivedEvent,
    ) -> Result<(), MailError>;

    async fn publish_modseq(
        &self,
        mailbox_id: &str,
        event: &bus::ModseqEvent,
    ) -> Result<(), MailError>;

    async fn publish_queue_wake(&self, event: &bus::QueueWakeEvent) -> Result<(), MailError>;
}

#[async_trait]
pub trait MxRateLimiter: Send + Sync {
    async fn acquire_domain_slot(&self, domain: &str, max_per_min: u32) -> Result<bool, MailError>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct NoopMailEventSink;

#[async_trait]
impl MailEventSink for NoopMailEventSink {
    async fn publish_arrived(
        &self,
        _workspace_id: &str,
        _event: &bus::ArrivedEvent,
    ) -> Result<(), MailError> {
        Ok(())
    }

    async fn publish_modseq(
        &self,
        _mailbox_id: &str,
        _event: &bus::ModseqEvent,
    ) -> Result<(), MailError> {
        Ok(())
    }

    async fn publish_queue_wake(&self, _event: &bus::QueueWakeEvent) -> Result<(), MailError> {
        Ok(())
    }
}

#[derive(Debug, Default)]
pub struct LocalMxRateLimiter {
    windows: Mutex<HashMap<String, (Instant, u32)>>,
}

impl LocalMxRateLimiter {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl MxRateLimiter for LocalMxRateLimiter {
    async fn acquire_domain_slot(&self, domain: &str, max_per_min: u32) -> Result<bool, MailError> {
        if max_per_min == 0 {
            return Ok(false);
        }
        let key = domain.trim().to_ascii_lowercase();
        let now = Instant::now();
        let window = Duration::from_secs(60);
        let mut guard = self.windows.lock().map_err(|_| {
            MailError::new(crate::ErrorCode::Internal, "rate limiter lock poisoned")
        })?;
        // Prune expired buckets opportunistically so map stays bounded.
        if guard.len() > 4096 {
            guard.retain(|_, (started, _)| now.duration_since(*started) < window);
        }
        let entry = guard.entry(key).or_insert((now, 0));
        if now.duration_since(entry.0) >= window {
            *entry = (now, 1);
            return Ok(true);
        }
        if entry.1 >= max_per_min {
            return Ok(false);
        }
        entry.1 += 1;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_mx_rate_limiter_enforces_per_minute_cap() {
        let limiter = LocalMxRateLimiter::new();
        assert!(limiter.acquire_domain_slot("Example.COM", 2).await.unwrap());
        assert!(limiter.acquire_domain_slot("example.com", 2).await.unwrap());
        assert!(!limiter.acquire_domain_slot("example.com", 2).await.unwrap());
        assert!(limiter.acquire_domain_slot("other.org", 2).await.unwrap());
    }
}
