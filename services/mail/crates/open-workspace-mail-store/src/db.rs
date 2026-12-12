//! Database pool abstraction (SQLite & PostgreSQL) and startup migration verification.
//!
//! `open-workspace-mail` never runs DDL migrations; Open Workspace's TypeScript database package
//! owns all schema definitions in `platform/database/src/schema/mail-native.ts`.

use open_workspace_mail_model::{ErrorCode, MailError, REQUIRED_MIGRATION_ID};
use sqlx::postgres::PgPoolOptions;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use sqlx::{PgPool, SqlitePool};
use std::str::FromStr;
use std::time::Duration;

const REQUIRED_TABLES: &[&str] = &[
    "mail_blobs",
    "mail_domains",
    "mail_mailboxes",
    "mail_folders",
    "mail_threads",
    "mail_messages",
    "mail_message_folders",
    "mail_drafts",
    "mail_attachments",
    "mail_outbox_queue",
    "mail_delivery_events",
    "mail_app_passwords",
];

#[derive(Debug, Clone)]
pub enum DbPool {
    Sqlite(SqlitePool),
    Postgres(PgPool),
}

impl DbPool {
    /// Connects to either PostgreSQL (`postgres://...` / `postgresql://...`) or SQLite.
    pub async fn connect(url_or_path: &str) -> Result<Self, MailError> {
        let trimmed = url_or_path.trim();
        if trimmed.starts_with("postgres://") || trimmed.starts_with("postgresql://") {
            let pool = PgPoolOptions::new()
                .max_connections(16)
                .acquire_timeout(Duration::from_secs(10))
                .connect(trimmed)
                .await
                .map_err(|e| {
                    MailError::new(
                        ErrorCode::Unavailable,
                        format!("PostgreSQL connection failed: {e}"),
                    )
                })?;
            Ok(Self::Postgres(pool))
        } else {
            let sqlite_url = if trimmed == ":memory:" {
                "sqlite::memory:".to_string()
            } else if trimmed.starts_with("sqlite:") {
                trimmed.to_string()
            } else {
                format!("sqlite://{trimmed}")
            };
            let opts = SqliteConnectOptions::from_str(&sqlite_url)
                .map_err(|e| {
                    MailError::new(ErrorCode::InvalidInput, format!("Invalid SQLite DSN: {e}"))
                })?
                .create_if_missing(true)
                .journal_mode(SqliteJournalMode::Wal)
                .foreign_keys(true)
                .busy_timeout(Duration::from_secs(5));
            let pool = SqlitePoolOptions::new()
                .max_connections(8)
                .acquire_timeout(Duration::from_secs(10))
                .connect_with(opts)
                .await
                .map_err(|e| {
                    MailError::new(
                        ErrorCode::Unavailable,
                        format!("SQLite connection failed: {e}"),
                    )
                })?;
            Ok(Self::Sqlite(pool))
        }
    }

    pub fn is_postgres(&self) -> bool {
        matches!(self, Self::Postgres(_))
    }

    pub fn is_sqlite(&self) -> bool {
        matches!(self, Self::Sqlite(_))
    }

    pub async fn ping(&self) -> Result<(), MailError> {
        match self {
            Self::Sqlite(pool) => {
                sqlx::query("SELECT 1").execute(pool).await.map_err(|e| {
                    MailError::new(ErrorCode::Unavailable, format!("DB ping failed: {e}"))
                })?;
            }
            Self::Postgres(pool) => {
                sqlx::query("SELECT 1").execute(pool).await.map_err(|e| {
                    MailError::new(ErrorCode::Unavailable, format!("DB ping failed: {e}"))
                })?;
            }
        }
        Ok(())
    }

    /// Verifies `schema_migrations >= REQUIRED_MIGRATION_ID` (845) and checks that all native
    /// mail tables are present without executing any DDL migrations.
    pub async fn verify_migrations(&self) -> Result<i64, MailError> {
        let version: i64 = match self {
            Self::Sqlite(pool) => {
                sqlx::query_scalar("SELECT COALESCE(MAX(id), 0) FROM schema_migrations")
                    .fetch_one(pool)
                    .await
                    .map_err(|e| {
                        MailError::new(
                            ErrorCode::PreconditionFailed,
                            format!("Failed to read schema_migrations: {e}"),
                        )
                    })?
            }
            Self::Postgres(pool) => sqlx::query_scalar::<_, i64>(
                "SELECT COALESCE(MAX(id), 0)::BIGINT FROM schema_migrations",
            )
            .fetch_one(pool)
            .await
            .map_err(|e| {
                MailError::new(
                    ErrorCode::PreconditionFailed,
                    format!("Failed to read schema_migrations: {e}"),
                )
            })?,
        };

        if version < REQUIRED_MIGRATION_ID {
            return Err(MailError::new(
                ErrorCode::PreconditionFailed,
                format!(
                    "Database schema_migrations version {version} is below required {REQUIRED_MIGRATION_ID}."
                ),
            ));
        }

        for table in REQUIRED_TABLES {
            let check_sql = format!("SELECT 1 FROM {table} LIMIT 0");
            let res = match self {
                Self::Sqlite(pool) => sqlx::query(&check_sql).execute(pool).await.map(|_| ()),
                Self::Postgres(pool) => sqlx::query(&check_sql).execute(pool).await.map(|_| ()),
            };
            if let Err(e) = res {
                return Err(MailError::new(
                    ErrorCode::PreconditionFailed,
                    format!("Required table {table} missing or unreadable: {e}"),
                ));
            }
        }

        Ok(version)
    }
}
