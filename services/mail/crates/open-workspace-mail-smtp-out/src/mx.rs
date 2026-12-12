use hickory_resolver::config::ResolverConfig;
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::proto::rr::RData;
use hickory_resolver::{Resolver, TokioResolver};
use open_workspace_mail_model::{ErrorCode, MailError};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Returns `true` if `ip` belongs to a private, loopback, CGNAT, link-local,
/// unspecified, multicast, or reserved network range that outbound MTA connections
/// MUST refuse unless explicitly permitted in loopback test mode.
pub fn is_forbidden_ssrf_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_ipv4(mapped);
            }
            is_forbidden_ipv6(v6)
        }
    }
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    // 0.0.0.0/8 ("this" network / unspecified)
    if octets[0] == 0 {
        return true;
    }
    // 10.0.0.0/8 (RFC 1918)
    if octets[0] == 10 {
        return true;
    }
    // 100.64.0.0/10 (RFC 6598 CGNAT)
    if octets[0] == 100 && (octets[1] & 0b1100_0000) == 64 {
        return true;
    }
    // 127.0.0.0/8 (loopback)
    if octets[0] == 127 {
        return true;
    }
    // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
    if octets[0] == 169 && octets[1] == 254 {
        return true;
    }
    // 172.16.0.0/12 (RFC 1918)
    if octets[0] == 172 && (16..=31).contains(&octets[1]) {
        return true;
    }
    // 192.0.0.0/24 (IETF protocol assignments)
    if octets[0] == 192 && octets[1] == 0 && octets[2] == 0 {
        return true;
    }
    // 192.168.0.0/16 (RFC 1918)
    if octets[0] == 192 && octets[1] == 168 {
        return true;
    }
    // 198.18.0.0/15 (benchmarking)
    if octets[0] == 198 && (18..=19).contains(&octets[1]) {
        return true;
    }
    // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
    if octets[0] >= 224 {
        return true;
    }
    false
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return true;
    }
    let segs = ip.segments();
    // fc00::/7 (Unique Local Addresses)
    if (segs[0] & 0xfe00) == 0xfc00 {
        return true;
    }
    // fe80::/10 (Link-local)
    if (segs[0] & 0xffc0) == 0xfe80 {
        return true;
    }
    // fec0::/10 (Deprecated site-local)
    if (segs[0] & 0xffc0) == 0xfec0 {
        return true;
    }
    // 64:ff9b::/96 (NAT64 well-known prefix -> check embedded IPv4)
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0] {
        let embedded = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            segs[6] as u8,
            (segs[7] >> 8) as u8,
            segs[7] as u8,
        );
        return is_forbidden_ipv4(embedded);
    }
    false
}

/// Filters resolved IP addresses through the SSRF policy.
/// Returns an error if all resolved addresses are blocked (or input is empty).
pub fn filter_ssrf_ips(ips: &[IpAddr], allow_loopback: bool) -> Result<Vec<IpAddr>, MailError> {
    if ips.is_empty() {
        return Err(MailError::new(
            ErrorCode::NotFound,
            "No IP addresses resolved for MX host.",
        ));
    }
    let allowed: Vec<IpAddr> = ips
        .iter()
        .copied()
        .filter(|ip| {
            if allow_loopback && ip.is_loopback() {
                true
            } else {
                !is_forbidden_ssrf_ip(*ip)
            }
        })
        .collect();
    if allowed.is_empty() {
        return Err(MailError::new(
            ErrorCode::Forbidden,
            "550 5.7.1 Outbound SMTP connection to private/loopback/link-local IP blocked by SSRF policy.",
        ));
    }
    Ok(allowed)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MxTarget {
    pub preference: u16,
    pub exchange: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MxLookupOutcome {
    Targets(Vec<MxTarget>),
    NullMx,
    NxDomain(String),
    TransientError(String),
}

/// Normalizes and sorts raw `(preference, exchange)` MX records per RFC 5321 & RFC 7505 (Null MX).
pub fn normalize_mx_records(domain: &str, records: &[(u16, String)]) -> MxLookupOutcome {
    if records.is_empty() {
        return MxLookupOutcome::Targets(vec![MxTarget {
            preference: 0,
            exchange: domain.trim().trim_end_matches('.').to_ascii_lowercase(),
        }]);
    }

    let mut targets = Vec::with_capacity(records.len());
    for (pref, raw_ex) in records {
        let trimmed = raw_ex.trim();
        if trimmed == "." || trimmed.is_empty() {
            // RFC 7505: MX 0 . indicates domain does not accept email.
            if *pref == 0 || records.len() == 1 {
                return MxLookupOutcome::NullMx;
            }
            continue;
        }
        targets.push(MxTarget {
            preference: *pref,
            exchange: trimmed.trim_end_matches('.').to_ascii_lowercase(),
        });
    }

    if targets.is_empty() {
        return MxLookupOutcome::NullMx;
    }

    targets.sort_by(|a, b| {
        a.preference
            .cmp(&b.preference)
            .then_with(|| a.exchange.cmp(&b.exchange))
    });
    MxLookupOutcome::Targets(targets)
}

#[derive(Clone)]
pub struct MxResolver {
    resolver: TokioResolver,
}

impl MxResolver {
    pub fn new() -> Result<Self, MailError> {
        let resolver = match TokioResolver::builder_tokio() {
            Ok(builder) => builder.build(),
            Err(_) => Resolver::builder_with_config(
                ResolverConfig::default(),
                TokioRuntimeProvider::default(),
            )
            .build(),
        }
        .map_err(|e| {
            MailError::new(
                ErrorCode::Internal,
                format!("DNS resolver init failed: {e}"),
            )
        })?;
        Ok(Self { resolver })
    }

    pub async fn resolve_mx(&self, domain: &str) -> MxLookupOutcome {
        let clean = domain.trim().trim_end_matches('.').to_ascii_lowercase();
        if clean.is_empty() {
            return MxLookupOutcome::NxDomain("Empty destination domain".to_string());
        }
        let fqdn = format!("{clean}.");
        match self.resolver.mx_lookup(fqdn).await {
            Ok(lookup) => {
                let mut raw = Vec::new();
                for record in lookup.answers() {
                    if let RData::MX(mx) = &record.data {
                        raw.push((mx.preference, mx.exchange.to_utf8()));
                    }
                }
                normalize_mx_records(&clean, &raw)
            }
            Err(err) => {
                if err.is_no_records_found() {
                    // RFC 5321 §5.1: implicit MX falls back to the domain's A/AAAA records.
                    MxLookupOutcome::Targets(vec![MxTarget {
                        preference: 0,
                        exchange: clean,
                    }])
                } else if err.is_nx_domain() {
                    MxLookupOutcome::NxDomain(format!("Domain {clean} does not exist (NXDOMAIN)"))
                } else {
                    MxLookupOutcome::TransientError(format!("MX lookup failed for {clean}: {err}"))
                }
            }
        }
    }

    pub async fn lookup_ips(&self, host: &str) -> Result<Vec<IpAddr>, (bool, String)> {
        if let Ok(ip) = host.trim().parse::<IpAddr>() {
            return Ok(vec![ip]);
        }
        let clean = host.trim().trim_end_matches('.').to_ascii_lowercase();
        let fqdn = format!("{clean}.");
        match self.resolver.lookup_ip(fqdn).await {
            Ok(lookup) => {
                let ips: Vec<IpAddr> = lookup.iter().collect();
                if ips.is_empty() {
                    Err((false, format!("No A/AAAA records found for {clean}")))
                } else {
                    Ok(ips)
                }
            }
            Err(err) => {
                let permanent = err.is_nx_domain() || err.is_no_records_found();
                Err((!permanent, format!("IP lookup failed for {clean}: {err}")))
            }
        }
    }
}
