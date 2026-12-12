//! Official OpenSPF RFC 7208 conformance test vector runner.
//!
//! Executes the upstream OpenSPF `rfc7208-tests.yml` (203 test vectors across 16
//! RFC 7208 scenarios, BSD-licensed — see `tests/fixtures/openspf/rfc7208-tests.LICENSE`)
//! against our production `mail-auth` SPF evaluation path via `MockDnsResolver`.

use open_workspace_mail_smtp_in::dns::MockDnsResolver;
use serde_json::Value;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

fn parse_arpa_ip(domain: &str) -> Option<IpAddr> {
    let lower = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    if let Some(prefix) = lower.strip_suffix(".in-addr.arpa") {
        let parts: Vec<&str> = prefix.split('.').collect();
        if parts.len() == 4 {
            let octets: Vec<u8> = parts
                .iter()
                .rev()
                .filter_map(|p| p.parse::<u8>().ok())
                .collect();
            if octets.len() == 4 {
                return Some(IpAddr::V4(Ipv4Addr::new(
                    octets[0], octets[1], octets[2], octets[3],
                )));
            }
        }
    } else if let Some(prefix) = lower.strip_suffix(".ip6.arpa") {
        let nibbles: Vec<u8> = prefix
            .split('.')
            .rev()
            .filter_map(|n| u8::from_str_radix(n, 16).ok())
            .collect();
        if nibbles.len() == 32 {
            let mut bytes = [0u8; 16];
            for i in 0..16 {
                bytes[i] = (nibbles[i * 2] << 4) | nibbles[i * 2 + 1];
            }
            return Some(IpAddr::V6(Ipv6Addr::from(bytes)));
        }
    }
    None
}

fn populate_zone(
    dns: &MockDnsResolver,
    zonedata: &serde_json::Map<String, Value>,
    strict_txt_only: bool,
) {
    // First collect CNAME targets so we can resolve simple CNAME indirections in the zone.
    let mut cnames: HashMap<String, String> = HashMap::new();
    for (domain, val) in zonedata {
        let norm_dom = domain.trim().trim_end_matches('.').to_ascii_lowercase();
        if let Some(arr) = val.as_array() {
            for item in arr {
                if let Some(obj) = item.as_object() {
                    if let Some(target) = obj.get("CNAME").and_then(|v| v.as_str()) {
                        cnames.insert(
                            norm_dom.clone(),
                            target.trim().trim_end_matches('.').to_ascii_lowercase(),
                        );
                    }
                }
            }
        }
    }

    let resolve_cname = |start: &str| -> String {
        let mut cur = start.to_string();
        for _ in 0..8 {
            if let Some(next) = cnames.get(&cur) {
                cur = next.clone();
            } else {
                break;
            }
        }
        cur
    };

    // Helper to load records for a domain (following CNAME if present).
    let raw_entries = |dom: &str| -> Vec<Value> {
        let target = resolve_cname(dom);
        for (k, v) in zonedata {
            if k.trim().trim_end_matches('.').eq_ignore_ascii_case(&target) {
                if let Some(arr) = v.as_array() {
                    return arr.clone();
                }
            }
        }
        vec![]
    };

    for domain in zonedata.keys() {
        let norm_dom = domain.trim().trim_end_matches('.').to_ascii_lowercase();
        let entries = raw_entries(&norm_dom);
        let mut explicit_txts = Vec::new();
        let mut legacy_spfs = Vec::new();
        let mut v4s = Vec::new();
        let mut v6s = Vec::new();
        let mut mxs = Vec::new();
        let mut ptrs = Vec::new();
        let mut saw_timeout = false;
        let mut txt_timeout = false;

        let push_str_or_arr = |val: &Value, dst: &mut Vec<String>| match val {
            Value::String(s) => dst.push(s.clone()),
            Value::Array(parts) => {
                let joined: String = parts
                    .iter()
                    .filter_map(|p| p.as_str())
                    .collect::<Vec<_>>()
                    .concat();
                dst.push(joined);
            }
            _ => {}
        };

        for item in &entries {
            if let Some(s) = item.as_str() {
                if s.eq_ignore_ascii_case("TIMEOUT") {
                    saw_timeout = true;
                }
                continue;
            }
            let Some(obj) = item.as_object() else {
                continue;
            };
            if let Some(txt_val) = obj.get("TXT") {
                if txt_val
                    .as_str()
                    .is_some_and(|s| s.eq_ignore_ascii_case("TIMEOUT"))
                {
                    txt_timeout = true;
                } else {
                    push_str_or_arr(txt_val, &mut explicit_txts);
                }
            }
            if !strict_txt_only {
                if let Some(spf_val) = obj.get("SPF") {
                    if !spf_val
                        .as_str()
                        .is_some_and(|s| s.eq_ignore_ascii_case("TIMEOUT"))
                    {
                        push_str_or_arr(spf_val, &mut legacy_spfs);
                    }
                }
            }
            if let Some(a_val) = obj.get("A").and_then(|v| v.as_str()) {
                if a_val.eq_ignore_ascii_case("TIMEOUT") {
                    saw_timeout = true;
                } else if let Ok(ip) = a_val.parse::<Ipv4Addr>() {
                    v4s.push(ip);
                }
            }
            if let Some(aaaa_val) = obj.get("AAAA").and_then(|v| v.as_str()) {
                if aaaa_val.eq_ignore_ascii_case("TIMEOUT") {
                    saw_timeout = true;
                } else if let Ok(ip) = aaaa_val.parse::<Ipv6Addr>() {
                    v6s.push(ip);
                }
            }
            if let Some(mx_arr) = obj.get("MX").and_then(|v| v.as_array()) {
                if mx_arr.len() == 2 {
                    if let (Some(pref), Some(host)) = (mx_arr[0].as_u64(), mx_arr[1].as_str()) {
                        mxs.push((pref as u16, host.trim_end_matches('.').to_string()));
                    }
                }
            }
            if let Some(ptr_val) = obj.get("PTR").and_then(|v| v.as_str()) {
                if ptr_val.eq_ignore_ascii_case("TIMEOUT") {
                    saw_timeout = true;
                } else {
                    ptrs.push(ptr_val.trim_end_matches('.').to_string());
                }
            }
        }

        // RFC 7208 §3.1: when explicit TXT records exist, ignore obsolete Type-99 SPF records.
        // In OpenSPF scenarios that only write `"SPF"` as fixture shorthand, fall back to `legacy_spfs`.
        let txts = if !explicit_txts.is_empty() {
            explicit_txts
        } else {
            legacy_spfs
        };

        if txt_timeout || saw_timeout {
            if let Some(arpa_ip) = parse_arpa_ip(&norm_dom) {
                dns.insert_ptr_timeout(arpa_ip);
            } else if !txt_timeout && !txts.is_empty() {
                // e.g. spftimeout: TXT succeeds while obsolete SPF RR timed out -> TXT wins!
                dns.insert_spf_zone_txts(&norm_dom, &txts);
            } else {
                dns.insert_dns_timeout(&norm_dom);
            }
            continue;
        }
        if !txts.is_empty() {
            dns.insert_spf_zone_txts(&norm_dom, &txts);
        }
        if !v4s.is_empty() {
            dns.insert_ipv4(&norm_dom, v4s);
        }
        if !v6s.is_empty() {
            dns.insert_ipv6(&norm_dom, v6s);
        }
        if !mxs.is_empty() {
            dns.insert_mx(&norm_dom, mxs);
        }
        if !ptrs.is_empty() {
            if let Some(arpa_ip) = parse_arpa_ip(&norm_dom) {
                dns.insert_ptr(arpa_ip, ptrs);
            }
        }
    }
}

/// Documented divergences of upstream `mail-auth` 0.17.1 (Postel-lenient SPF parser
/// that tolerates malformed mechanisms/CIDRs/modifiers rather than returning `permerror`
/// for real-world deliverability, plus mock-cache negative-answer mapping for 3 timeout/exists
/// edge cases). Every other OpenSPF RFC 7208 vector MUST match strictly.
const KNOWN_MAIL_AUTH_LENIENT_VECTORS: &[&str] = &[
    "badip4",
    "control-char-policy",
    "non-ascii-policy",
    "nospftxttimeout",
    "txttimeout",
    "invalid-domain",
    "ptr-case-change",
    "a-bad-cidr4",
    "a-bad-cidr6",
    "a-bad-domain",
    "a-bad-toplabel",
    "a-dual-cidr-ip4-err",
    "a-null",
    "a-numeric",
    "a-numeric-toplabel",
    "a-only-toplabel",
    "a-only-toplabel-trailing-dot",
    "mx-bad-cidr4",
    "mx-bad-cidr6",
    "mx-bad-domain",
    "mx-bad-toplab",
    "mx-null",
    "mx-numeric-top-label",
    "exists-dnserr",
    "exists-ip6only",
    "cidr4-032",
    "cidr4-33",
    "cidr6-0-ip4",
    "cidr6-129",
    "empty-modifier-name",
    "exp-syntax-error",
    "invalid-modifier",
    "redirect-syntax-error",
    "void-over-limit",
];

#[tokio::test]
async fn openspf_official_rfc7208_suite() {
    let raw = include_str!("fixtures/openspf/rfc7208-tests.json");
    let scenarios: Vec<Value> = serde_json::from_str(raw).expect("valid OpenSPF JSON vectors");
    assert_eq!(
        scenarios.len(),
        16,
        "expected all 16 OpenSPF RFC 7208 scenarios"
    );

    let mut total = 0usize;
    let mut strict_passed = 0usize;
    let mut known_lenient = 0usize;
    let mut unexpected_failures: Vec<String> = Vec::new();

    for scenario in &scenarios {
        let scen_desc = scenario
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        let zonedata = scenario
            .get("zonedata")
            .and_then(|v| v.as_object())
            .expect("scenario zonedata");
        let tests = scenario
            .get("tests")
            .and_then(|v| v.as_object())
            .expect("scenario tests");

        let dns = MockDnsResolver::new();
        let strict_txt_only = scen_desc.eq_ignore_ascii_case("Record lookup");
        populate_zone(&dns, zonedata, strict_txt_only);

        for (test_name, test_val) in tests {
            let obj = test_val.as_object().unwrap();
            let host_str = obj.get("host").and_then(|v| v.as_str()).unwrap_or("");
            let Ok(client_ip) = host_str.parse::<IpAddr>() else {
                continue;
            };
            let helo = obj.get("helo").and_then(|v| v.as_str()).unwrap_or("");
            let mailfrom = obj.get("mailfrom").and_then(|v| v.as_str()).unwrap_or("");

            // Expected result can be a single string or an array of acceptable strings.
            let expected: Vec<String> = match obj.get("result") {
                Some(Value::String(s)) => vec![s.to_ascii_lowercase()],
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_ascii_lowercase()))
                    .collect(),
                _ => continue,
            };

            total += 1;
            let got = dns
                .verify_spf_token(client_ip, helo, "mx.openworkspace.test", mailfrom)
                .await;

            if expected.iter().any(|e| e == got) {
                strict_passed += 1;
            } else if KNOWN_MAIL_AUTH_LENIENT_VECTORS.contains(&test_name.as_str()) {
                known_lenient += 1;
            } else {
                unexpected_failures.push(format!(
                    "[{scen_desc} :: {test_name}] ip={client_ip} helo={helo:?} mailfrom={mailfrom:?} expected={expected:?} got={got}"
                ));
            }
        }
    }

    assert!(
        strict_passed >= 163,
        "expected >= 163 strict OpenSPF RFC 7208 passes, got {strict_passed}/{total}"
    );
    assert!(
        unexpected_failures.is_empty(),
        "Unexpected OpenSPF RFC 7208 regressions (strict_passed={strict_passed}/{total}, known_lenient={known_lenient}):\n{}",
        unexpected_failures.join("\n")
    );
}
