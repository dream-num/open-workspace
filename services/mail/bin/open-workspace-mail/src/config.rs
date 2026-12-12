//! CLI flags and `WORKSPACE_*` environment configuration for `open-workspace-mail`.

use clap::{Parser, ValueEnum};
use open_workspace_mail_model::{ErrorCode, MailError};
use open_workspace_mail_smtp_in::RspamdFailMode;
use open_workspace_mail_store::S3Config;
use std::fmt;
use std::net::SocketAddr;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum RunMode {
    Standalone,
    Cluster,
}

impl RunMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Standalone => "standalone",
            Self::Cluster => "cluster",
        }
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "open-workspace-mail",
    version,
    about = "Open Workspace native Apache-2.0 mail service"
)]
pub struct CliArgs {
    /// Service operating mode (`standalone` or `cluster`).
    #[arg(
        long,
        value_enum,
        env = "WORKSPACE_MAIL_MODE",
        default_value = "standalone"
    )]
    pub mode: RunMode,

    /// Run in local test mode (ephemeral self-signed TLS certs, test-only peer override allowed).
    #[arg(long)]
    pub test: bool,

    /// Print the internal health/contract JSON skeleton and exit.
    #[arg(long)]
    pub check_contract: bool,
}

#[derive(Clone)]
pub struct ServiceConfig {
    pub mode: RunMode,
    pub test_mode: bool,
    pub data_dir: PathBuf,
    pub db_url: String,
    pub is_postgres: bool,
    pub s3: Option<S3Config>,
    pub bus_urls: Option<String>,
    pub bus_namespace: String,
    pub endpoint: String,
    pub internal_secret: Option<String>,
    pub gateway_url: Option<String>,
    pub smtp_bind: Option<SocketAddr>,
    pub submission_starttls_bind: Option<SocketAddr>,
    pub submission_tls_bind: Option<SocketAddr>,
    pub imap_tls_bind: Option<SocketAddr>,
    pub imap_starttls_bind: Option<SocketAddr>,
    pub proxy_protocol: bool,
    pub tls_cert: Option<PathBuf>,
    pub tls_key: Option<PathBuf>,
    pub cluster_ca: Option<PathBuf>,
    pub rspamd_url: Option<String>,
    pub rspamd_fail_mode: RspamdFailMode,
    pub clamav_addr: Option<SocketAddr>,
    pub test_peer_addr: Option<SocketAddr>,
    pub secret_key_b64: Option<String>,
    pub ehlo_domain: String,
}

impl fmt::Debug for ServiceConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServiceConfig")
            .field("mode", &self.mode)
            .field("test_mode", &self.test_mode)
            .field("data_dir", &self.data_dir)
            .field("db_url", &"[REDACTED]")
            .field("is_postgres", &self.is_postgres)
            .field("s3", &self.s3)
            .field("bus_urls", &self.bus_urls.as_ref().map(|_| "[REDACTED]"))
            .field("bus_namespace", &self.bus_namespace)
            .field("endpoint", &self.endpoint)
            .field(
                "internal_secret",
                &self.internal_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .field("gateway_url", &self.gateway_url)
            .field("smtp_bind", &self.smtp_bind)
            .field("submission_starttls_bind", &self.submission_starttls_bind)
            .field("submission_tls_bind", &self.submission_tls_bind)
            .field("imap_tls_bind", &self.imap_tls_bind)
            .field("imap_starttls_bind", &self.imap_starttls_bind)
            .field("proxy_protocol", &self.proxy_protocol)
            .field("tls_cert", &self.tls_cert)
            .field("tls_key", &self.tls_key)
            .field("cluster_ca", &self.cluster_ca)
            .field("rspamd_url", &self.rspamd_url)
            .field("rspamd_fail_mode", &self.rspamd_fail_mode)
            .field("clamav_addr", &self.clamav_addr)
            .field("test_peer_addr", &self.test_peer_addr)
            .field(
                "secret_key_b64",
                &self.secret_key_b64.as_ref().map(|_| "[REDACTED]"),
            )
            .field("ehlo_domain", &self.ehlo_domain)
            .finish()
    }
}

fn env_non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn parse_bool_env(key: &str) -> bool {
    env_non_empty(key)
        .is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

fn parse_optional_addr(raw: &str, name: &str) -> Result<Option<SocketAddr>, MailError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || matches!(
            trimmed.to_ascii_lowercase().as_str(),
            "off" | "none" | "disabled"
        )
    {
        return Ok(None);
    }
    let addr = trimmed.parse::<SocketAddr>().map_err(|e| {
        MailError::new(
            ErrorCode::InvalidInput,
            format!("Invalid socket address in {name}={trimmed}: {e}"),
        )
    })?;
    Ok(Some(addr))
}

#[derive(Default, Debug, PartialEq)]
struct ClientBinds {
    tls: Option<SocketAddr>,
    starttls: Option<SocketAddr>,
}

fn client_binds(
    raw: &str,
    name: &str,
    implicit_tls: impl Fn(u16) -> bool,
) -> Result<ClientBinds, MailError> {
    let mut binds = ClientBinds::default();
    for part in raw.split(',').map(str::trim) {
        let (addr, tls) = if let Some(addr) = part.strip_prefix("tls://") {
            (addr, Some(true))
        } else if let Some(addr) = part.strip_prefix("starttls://") {
            (addr, Some(false))
        } else {
            (part, None)
        };
        let Some(addr) = parse_optional_addr(addr, name)? else {
            if tls.is_some() {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    format!("Expected a socket address in {name}={part}"),
                ));
            }
            continue;
        };
        if tls.unwrap_or_else(|| implicit_tls(addr.port())) {
            binds.tls = Some(addr);
        } else {
            binds.starttls = Some(addr);
        }
    }
    Ok(binds)
}

impl ServiceConfig {
    pub fn from_cli_and_env(args: &CliArgs) -> Result<Self, MailError> {
        let test_mode = args.test || parse_bool_env("WORKSPACE_TESTING");
        let data_dir = env_non_empty("WORKSPACE_DATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
                PathBuf::from(home).join(".open-workspace")
            });

        let db_kind = env_non_empty("WORKSPACE_DATABASE")
            .unwrap_or_else(|| "sqlite".to_string())
            .to_ascii_lowercase();
        let db_url_env = env_non_empty("WORKSPACE_DATABASE_URL");
        let is_postgres = db_kind == "postgres"
            || db_url_env
                .as_deref()
                .is_some_and(|u| u.starts_with("postgres://") || u.starts_with("postgresql://"));

        let db_url = if let Some(u) = db_url_env {
            u
        } else if is_postgres {
            return Err(MailError::new(
                ErrorCode::NotConfigured,
                "WORKSPACE_DATABASE=postgres requires WORKSPACE_DATABASE_URL.",
            ));
        } else {
            data_dir
                .join("workspace.sqlite")
                .to_string_lossy()
                .into_owned()
        };

        let storage_kind = env_non_empty("WORKSPACE_STORAGE")
            .unwrap_or_else(|| "local".to_string())
            .to_ascii_lowercase();
        let s3 = if storage_kind == "s3" {
            let bucket = env_non_empty("WORKSPACE_S3_BUCKET").ok_or_else(|| {
                MailError::new(
                    ErrorCode::NotConfigured,
                    "WORKSPACE_STORAGE=s3 requires WORKSPACE_S3_BUCKET.",
                )
            })?;
            let region =
                env_non_empty("WORKSPACE_S3_REGION").unwrap_or_else(|| "us-east-1".to_string());
            let endpoint = env_non_empty("WORKSPACE_S3_ENDPOINT")
                .unwrap_or_else(|| format!("https://s3.{region}.amazonaws.com"));
            let prefix = env_non_empty("WORKSPACE_S3_PREFIX")
                .unwrap_or_default()
                .trim_matches('/')
                .to_string();
            let access_key_id = env_non_empty("WORKSPACE_S3_ACCESS_KEY_ID").ok_or_else(|| {
                MailError::new(
                    ErrorCode::NotConfigured,
                    "WORKSPACE_STORAGE=s3 requires WORKSPACE_S3_ACCESS_KEY_ID.",
                )
            })?;
            let secret_access_key =
                env_non_empty("WORKSPACE_S3_SECRET_ACCESS_KEY").ok_or_else(|| {
                    MailError::new(
                        ErrorCode::NotConfigured,
                        "WORKSPACE_STORAGE=s3 requires WORKSPACE_S3_SECRET_ACCESS_KEY.",
                    )
                })?;
            let session_token = env_non_empty("WORKSPACE_S3_SESSION_TOKEN");
            let force_path_style = env_non_empty("WORKSPACE_S3_FORCE_PATH_STYLE")
                .map(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
                .unwrap_or_else(|| env_non_empty("WORKSPACE_S3_ENDPOINT").is_some());
            Some(S3Config {
                endpoint,
                region,
                bucket,
                prefix,
                access_key_id,
                secret_access_key,
                session_token,
                force_path_style,
            })
        } else if storage_kind == "local" {
            None
        } else {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                format!("Unsupported WORKSPACE_STORAGE={storage_kind}."),
            ));
        };

        let bus_urls = env_non_empty("WORKSPACE_BUS").filter(|v| !v.eq_ignore_ascii_case("memory"));
        if args.mode == RunMode::Cluster && bus_urls.is_none() {
            return Err(MailError::new(
                ErrorCode::NotConfigured,
                "Cluster mode requires WORKSPACE_BUS (Valkey redis:// or rediss:// URL).",
            ));
        }

        let bus_namespace = env_non_empty("WORKSPACE_BUS_NAMESPACE").unwrap_or_default();
        let endpoint = env_non_empty("WORKSPACE_MAIL_ENDPOINT")
            .unwrap_or_else(|| "http://127.0.0.1:8026".to_string());
        let internal_secret = env_non_empty("WORKSPACE_MAIL_INTERNAL_SECRET");
        if !test_mode && internal_secret.is_none() {
            return Err(MailError::new(
                ErrorCode::NotConfigured,
                "WORKSPACE_MAIL_INTERNAL_SECRET is required outside --test mode.",
            ));
        }

        let gateway_url = env_non_empty("WORKSPACE_MAIL_GATEWAY_URL");

        let smtp_bind = match env_non_empty("WORKSPACE_MAIL_SMTP_BIND") {
            Some(raw) => parse_optional_addr(&raw, "WORKSPACE_MAIL_SMTP_BIND")?,
            None => {
                if test_mode {
                    None
                } else {
                    Some("0.0.0.0:25".parse().unwrap())
                }
            }
        };

        let submission = env_non_empty("WORKSPACE_MAIL_SUBMISSION_BIND");
        let imap = env_non_empty("WORKSPACE_MAIL_IMAP_BIND");
        let submission = client_binds(
            submission.as_deref().unwrap_or(if test_mode {
                ""
            } else {
                "0.0.0.0:587,0.0.0.0:465"
            }),
            "WORKSPACE_MAIL_SUBMISSION_BIND",
            |port| port == 465,
        )?;
        let imap = client_binds(
            imap.as_deref()
                .unwrap_or(if test_mode { "" } else { "0.0.0.0:993" }),
            "WORKSPACE_MAIL_IMAP_BIND",
            |port| port != 143,
        )?;

        let proxy_protocol = parse_bool_env("WORKSPACE_MAIL_PROXY_PROTOCOL");
        let tls_cert = env_non_empty("WORKSPACE_MAIL_TLS_CERT").map(PathBuf::from);
        let tls_key = env_non_empty("WORKSPACE_MAIL_TLS_KEY").map(PathBuf::from);
        let cluster_ca = env_non_empty("WORKSPACE_CLUSTER_CA")
            .or_else(|| env_non_empty("WORKSPACE_MAIL_TLS_CA"))
            .map(PathBuf::from);

        let rspamd_url = env_non_empty("WORKSPACE_MAIL_RSPAMD_URL");
        let rspamd_fail_mode = match env_non_empty("WORKSPACE_MAIL_RSPAMD_FAIL_MODE")
            .unwrap_or_else(|| "open".to_string())
            .to_ascii_lowercase()
            .as_str()
        {
            "open" => RspamdFailMode::Open,
            "closed" => RspamdFailMode::Closed,
            other => {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    format!("Invalid WORKSPACE_MAIL_RSPAMD_FAIL_MODE={other}"),
                ));
            }
        };

        let clamav_addr = match env_non_empty("WORKSPACE_MAIL_CLAMAV_ADDR") {
            Some(raw) => parse_optional_addr(&raw, "WORKSPACE_MAIL_CLAMAV_ADDR")?,
            None => None,
        };

        let test_peer_addr = if test_mode {
            match env_non_empty("WORKSPACE_MAIL_TEST_PEER_ADDR") {
                Some(raw) => parse_optional_addr(&raw, "WORKSPACE_MAIL_TEST_PEER_ADDR")?,
                None => None,
            }
        } else {
            None
        };

        let secret_key_b64 = env_non_empty("WORKSPACE_SECRET_KEY");
        let ehlo_domain = env_non_empty("WORKSPACE_MAIL_EHLO_DOMAIN")
            .unwrap_or_else(|| "mail.openworkspace.local".to_string());

        Ok(Self {
            mode: args.mode,
            test_mode,
            data_dir,
            db_url,
            is_postgres,
            s3,
            bus_urls,
            bus_namespace,
            endpoint,
            internal_secret,
            gateway_url,
            smtp_bind,
            submission_starttls_bind: submission.starttls,
            submission_tls_bind: submission.tls,
            imap_tls_bind: imap.tls,
            imap_starttls_bind: imap.starttls,
            proxy_protocol,
            tls_cert,
            tls_key,
            cluster_ca,
            rspamd_url,
            rspamd_fail_mode,
            clamav_addr,
            test_peer_addr,
            secret_key_b64,
            ehlo_domain,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_listeners_infer_bare_ports_and_honor_explicit_transports() {
        let submission = |s: &str| client_binds(s, "WORKSPACE_MAIL_SUBMISSION_BIND", |p| p == 465);
        let imap = |s: &str| client_binds(s, "WORKSPACE_MAIL_IMAP_BIND", |p| p != 143);
        assert_eq!(
            submission("127.0.0.1:465,127.0.0.1:1587").unwrap(),
            submission("tls://127.0.0.1:465, starttls://127.0.0.1:1587").unwrap()
        );
        assert_eq!(
            imap("[::1]:143,[::1]:1993").unwrap(),
            imap("starttls://[::1]:143,tls://[::1]:1993").unwrap()
        );
        let custom = "tls://127.0.0.1:1465,starttls://127.0.0.1:1143";
        let expected = ClientBinds {
            tls: Some("127.0.0.1:1465".parse().unwrap()),
            starttls: Some("127.0.0.1:1143".parse().unwrap()),
        };
        assert_eq!(submission(custom).unwrap(), expected);
        assert_eq!(imap(custom).unwrap(), expected);
        assert_eq!(imap("off").unwrap(), ClientBinds::default());
        assert!(imap("starttls://").is_err());
        assert!(submission("tls://off").is_err());
        assert!(submission("plain://127.0.0.1:587").is_err());
    }
}
