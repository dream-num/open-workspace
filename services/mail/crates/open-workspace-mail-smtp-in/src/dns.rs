//! DNS resolution, SPF/DKIM/DMARC/ARC verification (`mail-auth`), and DNSBL lookups.
//!
//! Production deployments use `HickoryDnsResolver` (`hickory-resolver`), while tests can inject
//! `MockDnsResolver` (backed by a deterministic in-memory `DnsCache` that never touches the network).

use async_trait::async_trait;
use hickory_resolver::config::{ResolverConfig, ResolverOpts};
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::proto::op::ResponseCode;
use hickory_resolver::proto::rr::{Name, RData};
use hickory_resolver::TokioResolver;
use mail_auth::dkim::DomainKey;
use mail_auth::dmarc::verify::DmarcParameters;
use mail_auth::dmarc::{DmarcRecord, Policy};
use mail_auth::dns::{
    DnsCache, DnssecStatus, Mx, Negative, RecordSet, ResolverCache, ToFqdn, TxtRecordParser,
};
use mail_auth::headers::HeaderWriter;
use mail_auth::spf::verify::SpfParameters;
use mail_auth::spf::SpfRecord;
use mail_auth::{
    ArcResult, AuthenticatedMessage, AuthenticationResults, DkimResult, DmarcResult, DnsError,
    Error, MessageAuthenticator, Parameters, SpfResult, TxtRecord,
};
use open_workspace_mail_model::{ErrorCode, MailError};
use std::borrow::Borrow;
use std::collections::HashMap;
use std::hash::Hash;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DmarcPolicyAction {
    None,
    Quarantine,
    Reject,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthVerifySummary {
    pub spf_pass: bool,
    pub dkim_pass: bool,
    pub dmarc_fail: bool,
    pub dmarc_policy: DmarcPolicyAction,
    pub arc_pass: bool,
    pub auth_results_header: String,
}

impl AuthVerifySummary {
    pub fn none(ehlo_domain: &str) -> Self {
        Self {
            spf_pass: false,
            dkim_pass: false,
            dmarc_fail: false,
            dmarc_policy: DmarcPolicyAction::None,
            arc_pass: false,
            auth_results_header: format!("Authentication-Results: {ehlo_domain}; none\r\n"),
        }
    }
}

#[async_trait]
pub trait DnsResolver: Send + Sync {
    async fn verify_message_auth(
        &self,
        raw_bytes: &[u8],
        client_ip: IpAddr,
        helo_domain: &str,
        host_domain: &str,
        mail_from: &str,
    ) -> AuthVerifySummary;

    async fn lookup_ipv4(&self, fqdn: &str) -> Result<Vec<Ipv4Addr>, MailError>;

    async fn check_dnsbl(&self, ip: IpAddr, zones: &[String]) -> Result<Option<String>, MailError> {
        if zones.is_empty() {
            return Ok(None);
        }
        let reversed = reverse_ip_labels(ip);
        for zone in zones {
            let z = zone.trim().trim_matches('.');
            if z.is_empty() {
                continue;
            }
            let query_host = format!("{reversed}.{z}.");
            match self.lookup_ipv4(&query_host).await {
                Ok(addrs) => {
                    if addrs.iter().any(|ip| ip.octets()[0] == 127) {
                        return Ok(Some(z.to_string()));
                    }
                }
                Err(e) if e.code == ErrorCode::NotFound => continue,
                Err(_) => continue,
            }
        }
        Ok(None)
    }
}

pub fn reverse_ip_labels(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, d] = v4.octets();
            format!("{d}.{c}.{b}.{a}")
        }
        IpAddr::V6(v6) => {
            let bytes = v6.octets();
            let mut parts = Vec::with_capacity(32);
            for b in bytes.iter().rev() {
                parts.push(format!("{:x}", b & 0x0f));
                parts.push(format!("{:x}", (b >> 4) & 0x0f));
            }
            parts.join(".")
        }
    }
}

/// Production DNS resolver backed by `hickory-resolver` and `mail-auth`.
pub struct HickoryDnsResolver {
    authenticator: MessageAuthenticator,
    resolver: TokioResolver,
}

impl HickoryDnsResolver {
    pub fn from_system_or_default() -> Result<Self, MailError> {
        let authenticator = MessageAuthenticator::new_system_conf()
            .or_else(|_| {
                MessageAuthenticator::new(ResolverConfig::default(), ResolverOpts::default())
            })
            .map_err(|e| MailError::new(ErrorCode::Internal, format!("DNS init failed: {e}")))?;

        let resolver = TokioResolver::builder_tokio()
            .and_then(|b| b.build())
            .or_else(|_| {
                TokioResolver::builder_with_config(
                    ResolverConfig::default(),
                    TokioRuntimeProvider::default(),
                )
                .build()
            })
            .map_err(|e| {
                MailError::new(ErrorCode::Internal, format!("Resolver init failed: {e}"))
            })?;

        Ok(Self {
            authenticator,
            resolver,
        })
    }
}

#[async_trait]
impl DnsResolver for HickoryDnsResolver {
    async fn verify_message_auth(
        &self,
        raw_bytes: &[u8],
        client_ip: IpAddr,
        helo_domain: &str,
        host_domain: &str,
        mail_from: &str,
    ) -> AuthVerifySummary {
        run_mail_auth(
            &self.authenticator,
            None::<&MockDnsCaches>,
            raw_bytes,
            client_ip,
            helo_domain,
            host_domain,
            mail_from,
        )
        .await
    }

    async fn lookup_ipv4(&self, fqdn: &str) -> Result<Vec<Ipv4Addr>, MailError> {
        let name = Name::from_str_relaxed(fqdn)
            .map_err(|e| MailError::new(ErrorCode::InvalidInput, format!("Bad DNS name: {e}")))?;
        match self.resolver.ipv4_lookup(name).await {
            Ok(lookup) => {
                let ips = lookup
                    .answers()
                    .iter()
                    .filter_map(|r| match r.data {
                        RData::A(a) => Some(a.0),
                        _ => None,
                    })
                    .collect();
                Ok(ips)
            }
            Err(e) if e.is_no_records_found() || e.is_nx_domain() => {
                Err(MailError::new(ErrorCode::NotFound, "NXDOMAIN"))
            }
            Err(e) => Err(MailError::new(
                ErrorCode::Unavailable,
                format!("DNS lookup failed: {e}"),
            )),
        }
    }
}

// -----------------------------------------------------------------------------
// Mock / Deterministic DNS Resolver for Unit & Integration Tests
// -----------------------------------------------------------------------------

type CachedAnswer<T> = Result<RecordSet<T>, Negative>;

#[derive(Debug, Default)]
pub struct OfflineMapCache<K, V> {
    map: Mutex<HashMap<K, (V, Instant)>>,
    default_nxdomain: Option<V>,
}

impl<K, V> OfflineMapCache<K, V> {
    pub fn with_default_nxdomain(default_nxdomain: V) -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
            default_nxdomain: Some(default_nxdomain),
        }
    }
}

impl<K: Hash + Eq, V: Clone> ResolverCache<K, V> for OfflineMapCache<K, V> {
    fn get<Q>(&self, name: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let guard = self.map.lock().ok()?;
        if let Some((val, expires)) = guard.get(name) {
            if *expires > Instant::now() {
                return Some(val.clone());
            }
        }
        self.default_nxdomain.clone()
    }

    fn remove<Q>(&self, name: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.map.lock().ok()?.remove(name).map(|(val, _)| val)
    }

    fn insert(&self, key: K, value: V, valid_until: Instant) {
        if let Ok(mut guard) = self.map.lock() {
            guard.insert(key, (value, valid_until));
        }
    }
}

pub struct MockDnsCaches {
    txt: OfflineMapCache<Box<str>, TxtRecord>,
    mx: OfflineMapCache<Box<str>, CachedAnswer<Mx>>,
    ipv4: OfflineMapCache<Box<str>, CachedAnswer<Ipv4Addr>>,
    ipv6: OfflineMapCache<Box<str>, CachedAnswer<Ipv6Addr>>,
    ptr: OfflineMapCache<IpAddr, CachedAnswer<Box<str>>>,
}

impl Default for MockDnsCaches {
    fn default() -> Self {
        let nx_txt = TxtRecord::Error(Error::Dns(DnsError::RecordNotFound(ResponseCode::NXDomain)));
        let nx = Negative {
            code: ResponseCode::NXDomain,
        };
        Self {
            txt: OfflineMapCache::with_default_nxdomain(nx_txt),
            mx: OfflineMapCache::with_default_nxdomain(Err(nx)),
            ipv4: OfflineMapCache::with_default_nxdomain(Err(nx)),
            ipv6: OfflineMapCache::with_default_nxdomain(Err(nx)),
            ptr: OfflineMapCache::with_default_nxdomain(Err(nx)),
        }
    }
}

impl DnsCache for MockDnsCaches {
    type Txt = OfflineMapCache<Box<str>, TxtRecord>;
    type Mx = OfflineMapCache<Box<str>, CachedAnswer<Mx>>;
    type Ipv4 = OfflineMapCache<Box<str>, CachedAnswer<Ipv4Addr>>;
    type Ipv6 = OfflineMapCache<Box<str>, CachedAnswer<Ipv6Addr>>;
    type Ptr = OfflineMapCache<IpAddr, CachedAnswer<Box<str>>>;

    fn txt(&self) -> Option<&Self::Txt> {
        Some(&self.txt)
    }
    fn mx(&self) -> Option<&Self::Mx> {
        Some(&self.mx)
    }
    fn ipv4(&self) -> Option<&Self::Ipv4> {
        Some(&self.ipv4)
    }
    fn ipv6(&self) -> Option<&Self::Ipv6> {
        Some(&self.ipv6)
    }
    fn ptr(&self) -> Option<&Self::Ptr> {
        Some(&self.ptr)
    }
}

/// Deterministic offline DNS resolver for testing SPF, DKIM, DMARC, ARC, and DNSBL.
pub struct MockDnsResolver {
    authenticator: MessageAuthenticator,
    caches: MockDnsCaches,
}

impl MockDnsResolver {
    pub fn new() -> Self {
        let authenticator =
            MessageAuthenticator::new(ResolverConfig::default(), ResolverOpts::default())
                .expect("offline resolver config");
        Self {
            authenticator,
            caches: MockDnsCaches::default(),
        }
    }

    fn expiry() -> Instant {
        Instant::now() + Duration::from_secs(3600)
    }

    pub fn insert_spf(&self, domain: &str, spf_txt: &str) -> Result<(), MailError> {
        let key = domain.to_fqdn().into_owned().into_boxed_str();
        let parsed = SpfRecord::parse(spf_txt.as_bytes())
            .map_err(|e| MailError::new(ErrorCode::InvalidInput, format!("Bad SPF record: {e}")))?;
        self.caches
            .txt
            .insert(key, TxtRecord::Spf(Arc::new(parsed)), Self::expiry());
        Ok(())
    }

    pub fn insert_dmarc(&self, domain: &str, dmarc_txt: &str) -> Result<(), MailError> {
        let clean = domain.trim().trim_end_matches('.');
        let dmarc_name = if clean.to_ascii_lowercase().starts_with("_dmarc.") {
            clean.to_string()
        } else {
            format!("_dmarc.{clean}")
        };
        let key = dmarc_name.to_fqdn().into_owned().into_boxed_str();
        let parsed = DmarcRecord::parse(dmarc_txt.as_bytes()).map_err(|e| {
            MailError::new(ErrorCode::InvalidInput, format!("Bad DMARC record: {e}"))
        })?;
        self.caches
            .txt
            .insert(key, TxtRecord::Dmarc(Arc::new(parsed)), Self::expiry());
        Ok(())
    }

    pub fn insert_dkim(
        &self,
        selector: &str,
        domain: &str,
        dkim_txt: &str,
    ) -> Result<(), MailError> {
        let fqdn = format!(
            "{}._domainkey.{}",
            selector.trim(),
            domain.trim().trim_end_matches('.')
        );
        let key = fqdn.to_fqdn().into_owned().into_boxed_str();
        let parsed = DomainKey::parse(dkim_txt.as_bytes()).map_err(|e| {
            MailError::new(ErrorCode::InvalidInput, format!("Bad DKIM record: {e}"))
        })?;
        self.caches
            .txt
            .insert(key, TxtRecord::DomainKey(Arc::new(parsed)), Self::expiry());
        Ok(())
    }

    pub fn insert_ipv4(&self, fqdn: &str, addrs: Vec<Ipv4Addr>) {
        let key = fqdn.to_fqdn().into_owned().into_boxed_str();
        let rs = RecordSet {
            records: addrs.into(),
            dnssec_status: DnssecStatus::Indeterminate,
        };
        self.caches.ipv4.insert(key, Ok(rs), Self::expiry());
    }

    pub fn insert_ipv6(&self, fqdn: &str, addrs: Vec<Ipv6Addr>) {
        let key = fqdn.to_fqdn().into_owned().into_boxed_str();
        let rs = RecordSet {
            records: addrs.into(),
            dnssec_status: DnssecStatus::Indeterminate,
        };
        self.caches.ipv6.insert(key, Ok(rs), Self::expiry());
    }

    pub fn insert_mx(&self, fqdn: &str, mxs: Vec<(u16, String)>) {
        let key = fqdn.to_fqdn().into_owned().into_boxed_str();
        let entries: Vec<Mx> = mxs
            .into_iter()
            .map(|(preference, exch)| Mx {
                exchanges: Box::new([exch.into_boxed_str()]),
                preference,
            })
            .collect();
        let rs = RecordSet {
            records: entries.into(),
            dnssec_status: DnssecStatus::Indeterminate,
        };
        self.caches.mx.insert(key, Ok(rs), Self::expiry());
    }

    pub fn insert_ptr(&self, ip: IpAddr, names: Vec<String>) {
        let boxed: Vec<Box<str>> = names.into_iter().map(|s| s.into_boxed_str()).collect();
        let rs = RecordSet {
            records: boxed.into(),
            dnssec_status: DnssecStatus::Indeterminate,
        };
        self.caches.ptr.insert(ip, Ok(rs), Self::expiry());
    }

    /// Inserts raw TXT records for a domain following RFC 7208 §4.5 selection rules
    /// (filter to `v=spf1` records; >1 SPF record or syntax error yields `permerror`).
    pub fn insert_spf_zone_txts(&self, domain: &str, txts: &[String]) {
        let key = domain.to_fqdn().into_owned().into_boxed_str();
        let spf_txts: Vec<&str> = txts
            .iter()
            .map(|s| s.as_str())
            .filter(|s| {
                let lower = s.to_ascii_lowercase();
                lower == "v=spf1" || lower.starts_with("v=spf1 ") || lower.starts_with("v=spf1\t")
            })
            .collect();
        if spf_txts.len() > 1 {
            self.caches
                .txt
                .insert(key, TxtRecord::Error(Error::Parse), Self::expiry());
            return;
        }
        if let Some(raw) = spf_txts.first() {
            let rec = match SpfRecord::parse(raw.as_bytes()) {
                Ok(parsed) => TxtRecord::Spf(Arc::new(parsed)),
                Err(e) => TxtRecord::Error(e),
            };
            self.caches.txt.insert(key, rec, Self::expiry());
        } else {
            self.caches.txt.insert(
                key,
                TxtRecord::Error(Error::Dns(DnsError::RecordNotFound(ResponseCode::NoError))),
                Self::expiry(),
            );
        }
    }

    /// Marks all record types (TXT, A, AAAA, MX) for `fqdn` as DNS transient timeout (`SERVFAIL`).
    pub fn insert_dns_timeout(&self, fqdn: &str) {
        let key = fqdn.to_fqdn().into_owned().into_boxed_str();
        let servfail = Negative {
            code: ResponseCode::ServFail,
        };
        self.caches.txt.insert(
            key.clone(),
            TxtRecord::Error(Error::Dns(DnsError::Resolver("timeout".to_string()))),
            Self::expiry(),
        );
        self.caches
            .ipv4
            .insert(key.clone(), Err(servfail), Self::expiry());
        self.caches
            .ipv6
            .insert(key.clone(), Err(servfail), Self::expiry());
        self.caches.mx.insert(key, Err(servfail), Self::expiry());
    }

    /// Marks PTR lookup for `ip` as DNS transient timeout (`SERVFAIL`).
    pub fn insert_ptr_timeout(&self, ip: IpAddr) {
        let servfail = Negative {
            code: ResponseCode::ServFail,
        };
        self.caches.ptr.insert(ip, Err(servfail), Self::expiry());
    }

    /// Evaluates SPF via the same `mail-auth` path as production and returns the RFC 7208 result token.
    pub async fn verify_spf_token(
        &self,
        client_ip: IpAddr,
        helo_domain: &str,
        host_domain: &str,
        mail_from: &str,
    ) -> &'static str {
        let spf_params =
            SpfParameters::helo_and_mail_from(client_ip, helo_domain, host_domain, mail_from);
        let out = self
            .authenticator
            .verify_spf(Parameters::new(spf_params).with_cache(&self.caches))
            .await;
        match out.result() {
            SpfResult::Pass => "pass",
            SpfResult::Fail => "fail",
            SpfResult::SoftFail => "softfail",
            SpfResult::Neutral => "neutral",
            SpfResult::TempError => "temperror",
            SpfResult::PermError => "permerror",
            SpfResult::None => "none",
        }
    }
}

impl Default for MockDnsResolver {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl DnsResolver for MockDnsResolver {
    async fn verify_message_auth(
        &self,
        raw_bytes: &[u8],
        client_ip: IpAddr,
        helo_domain: &str,
        host_domain: &str,
        mail_from: &str,
    ) -> AuthVerifySummary {
        run_mail_auth(
            &self.authenticator,
            Some(&self.caches),
            raw_bytes,
            client_ip,
            helo_domain,
            host_domain,
            mail_from,
        )
        .await
    }

    async fn lookup_ipv4(&self, fqdn: &str) -> Result<Vec<Ipv4Addr>, MailError> {
        let key = fqdn.to_fqdn();
        match self.caches.ipv4.get::<str>(key.as_ref()) {
            Some(Ok(rs)) => Ok(rs.records.to_vec()),
            _ => Err(MailError::new(ErrorCode::NotFound, "NXDOMAIN")),
        }
    }
}

async fn run_mail_auth<C: DnsCache>(
    authenticator: &MessageAuthenticator,
    cache: Option<&C>,
    raw_bytes: &[u8],
    client_ip: IpAddr,
    helo_domain: &str,
    host_domain: &str,
    mail_from: &str,
) -> AuthVerifySummary {
    let clean_helo = if helo_domain.trim().is_empty() {
        "unknown"
    } else {
        helo_domain.trim()
    };
    let clean_from = mail_from.trim();
    let mail_from_domain = clean_from
        .split_once('@')
        .map(|(_, d)| d)
        .filter(|d| !d.is_empty())
        .unwrap_or(clean_helo);

    let spf_params =
        SpfParameters::helo_and_mail_from(client_ip, clean_helo, host_domain, clean_from);

    let spf_output = match cache {
        Some(c) => {
            authenticator
                .verify_spf(Parameters::new(spf_params).with_cache(c))
                .await
        }
        None => authenticator.verify_spf(spf_params).await,
    };
    let spf_pass = spf_output.result() == SpfResult::Pass;

    let Some(parsed_msg) = AuthenticatedMessage::parse(raw_bytes) else {
        let mut ar = AuthenticationResults::new(host_domain);
        ar.set_spf_result(&spf_output, &spf_params);
        return AuthVerifySummary {
            spf_pass,
            dkim_pass: false,
            dmarc_fail: false,
            dmarc_policy: DmarcPolicyAction::None,
            arc_pass: false,
            auth_results_header: ar.to_header(),
        };
    };

    let dkim_outputs = match cache {
        Some(c) => {
            authenticator
                .verify_dkim(Parameters::new(&parsed_msg).with_cache(c))
                .await
        }
        None => authenticator.verify_dkim(&parsed_msg).await,
    };
    let dkim_pass = dkim_outputs
        .iter()
        .any(|o| matches!(o.result(), DkimResult::Pass));

    let dmarc_params =
        DmarcParameters::new(&parsed_msg, &dkim_outputs, mail_from_domain, &spf_output);
    let dmarc_output = match cache {
        Some(c) => {
            authenticator
                .verify_dmarc(Parameters::new(dmarc_params).with_cache(c))
                .await
        }
        None => authenticator.verify_dmarc(dmarc_params).await,
    };

    let arc_output = match cache {
        Some(c) => {
            authenticator
                .verify_arc(Parameters::new(&parsed_msg).with_cache(c))
                .await
        }
        None => authenticator.verify_arc(&parsed_msg).await,
    };
    let arc_pass = matches!(arc_output.result(), ArcResult::Pass);

    let dmarc_fail = matches!(dmarc_output.result(), DmarcResult::Fail(_));
    let dmarc_policy = match dmarc_output.policy() {
        Policy::Reject => DmarcPolicyAction::Reject,
        Policy::Quarantine => DmarcPolicyAction::Quarantine,
        Policy::None | Policy::Unspecified => DmarcPolicyAction::None,
    };

    let mut ar = AuthenticationResults::new(host_domain);
    ar.set_dkim_results(&dkim_outputs, parsed_msg.first_from_address());
    ar.set_spf_result(&spf_output, &spf_params);
    ar.set_dmarc_result(&dmarc_output);
    if !matches!(arc_output.result(), ArcResult::None) {
        ar.set_arc_result(&arc_output, client_ip);
    }

    AuthVerifySummary {
        spf_pass,
        dkim_pass,
        dmarc_fail,
        dmarc_policy,
        arc_pass,
        auth_results_header: ar.to_header(),
    }
}
