//! Lane 1 crate: SQLite & PostgreSQL native mail repository and SHA-256 content-addressed
//! Blob store with Zstd compression and 24-hour grace-period GC (decision 0105).

pub mod blob;
pub mod db;
pub mod dkim;
pub mod repo;

pub use blob::{BlobStore, LocalBlobStore, S3BlobStore, S3Config};
pub use db::DbPool;
pub use dkim::{format_dkim_dns_value, generate_dkim_keypair, DkimAlg, DkimKeySealer, DkimKeypair};
pub use open_workspace_mail_mime::MimeLimits;
pub use repo::messages::{IngestMessageInput, IngestMessageResult};
pub use repo::outbox::{
    EnqueueOutboundRequest, FlagOp, ImapFlagUpdate, ImapMessageMeta, ImapSearchCriteria,
    OutboxEntry, RecordDeliveryEventInput,
};
pub use repo::{
    DkimSigningMaterial, MailStore, StoredBlobInfo, MAX_DECOMPRESSED_BLOB_BYTES,
    MAX_DECOMPRESSION_RATIO, VACATION_DEDUP_WINDOW_MS,
};

pub const BLOB_GC_GRACE_MS: i64 = 24 * 60 * 60 * 1_000;
pub const COMPRESSION_MIN_BYTES: usize = 512;

/// Decides whether a blob should be Zstd-compressed based on content type and minimum size.
pub fn should_compress_blob(content_type: &str, raw_size: usize) -> bool {
    if raw_size < COMPRESSION_MIN_BYTES {
        return false;
    }
    let ct = content_type.trim().to_ascii_lowercase();
    !(ct.starts_with("image/jpeg")
        || ct.starts_with("image/png")
        || ct.starts_with("image/webp")
        || ct.starts_with("video/")
        || ct.starts_with("audio/")
        || ct == "application/zip"
        || ct == "application/gzip"
        || ct == "application/zstd"
        || ct == "application/pdf")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_compression_for_small_or_already_compressed_blobs() {
        assert!(!should_compress_blob("text/plain", 128));
        assert!(should_compress_blob("message/rfc822", 4096));
        assert!(!should_compress_blob("application/pdf", 100_000));
    }
}
