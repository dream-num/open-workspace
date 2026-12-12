//! Differential MIME regression suite against the official CPython `test_email/data/` corpus
//! (48 real-world RFC 5322 / 2045 / 2047 / 2231 / malformed email samples, PSF-2.0 / 0BSD —
//! see `tests/fixtures/cpython_email/LICENSE`).
//!
//! Feeds every official CPython message into BOTH:
//! 1. Our native Rust `parse_rfc5322` + `normalize_subject` pipeline; and
//! 2. Python 3's standard library `email.message_from_bytes(..., policy=email.policy.default)`
//!    as an independent differential oracle.

use open_workspace_mail_mime::{normalize_subject, parse_rfc5322, MimeLimits};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/cpython_email")
}

fn norm_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[test]
fn cpython_official_48_message_corpus_zero_panic_and_differential_oracle() {
    let dir = fixture_dir();
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .expect("cpython_email fixture dir")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("msg_") && n.ends_with(".txt"))
        })
        .collect();
    files.sort();
    assert_eq!(
        files.len(),
        48,
        "expected all 48 official CPython test_email msg_*.txt fixtures"
    );

    // 1. Parse every single fixture with our Rust MIME parser — zero panics, clean metadata.
    let mut rust_results: BTreeMap<String, (String, Vec<String>, usize)> = BTreeMap::new();
    let mut parsed_ok = 0usize;
    for path in &files {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        let raw = std::fs::read(path).unwrap();
        let parsed = parse_rfc5322(&raw, &MimeLimits::default())
            .unwrap_or_else(|e| panic!("parse_rfc5322 failed on CPython fixture {name}: {e:?}"));
        let _ = normalize_subject(&parsed.subject);
        let from_addrs: Vec<String> = parsed
            .from
            .iter()
            .map(|a| a.email.trim().to_ascii_lowercase())
            .filter(|a| !a.is_empty())
            .collect();
        rust_results.insert(
            name,
            (
                norm_ws(&parsed.subject),
                from_addrs,
                parsed.attachments.len(),
            ),
        );
        parsed_ok += 1;
    }
    assert_eq!(parsed_ok, 48);

    // 2. Differential comparison against Python 3 stdlib `email` (runs on macOS & Ubuntu CI).
    let py_check = Command::new("python3").arg("--version").output();
    if !matches!(py_check, Ok(out) if out.status.success()) {
        eprintln!("Skipping Python differential oracle (python3 not found)");
        return;
    }

    let py_oracle = r#"
import email, email.policy, email.utils, glob, os, sys

d = sys.argv[1]
for p in sorted(glob.glob(os.path.join(d, "msg_*.txt"))):
    name = os.path.basename(p)
    raw = open(p, "rb").read()
    try:
        msg = email.message_from_bytes(raw, policy=email.policy.default)
        subj = ""
        try:
            subj = " ".join(str(msg.get("Subject", "") or "").split()).replace("\t", " ")
        except Exception:
            subj = ""
        from_raw = ""
        try:
            from_raw = str(msg.get("From", "") or "")
        except Exception:
            from_raw = ""
        _, addr = email.utils.parseaddr(from_raw)
        addr = addr.strip().lower().replace("\t", "")
        if "@" not in addr or any(c.isspace() for c in addr):
            addr = ""
        print(f"{name}\t{addr}\t{subj}")
    except Exception:
        pass
"#;

    let output = Command::new("python3")
        .arg("-c")
        .arg(py_oracle)
        .arg(&dir)
        .output()
        .expect("run python3 email oracle");
    assert!(
        output.status.success(),
        "python3 email oracle failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut py_map: BTreeMap<String, (String, String)> = BTreeMap::new();
    for line in stdout.lines() {
        let mut parts = line.splitn(3, '\t');
        if let (Some(name), Some(addr), Some(subj)) = (parts.next(), parts.next(), parts.next()) {
            py_map.insert(name.to_string(), (addr.to_string(), subj.to_string()));
        }
    }

    let mut from_checked = 0usize;
    let mut subject_checked = 0usize;
    let mut diffs = Vec::new();

    for (name, (r_subj, r_froms, _r_atts)) in &rust_results {
        let Some((py_from, py_subj)) = py_map.get(name) else {
            continue;
        };
        if !py_from.is_empty() && py_from.is_ascii() {
            from_checked += 1;
            if !r_froms.iter().any(|a| a == py_from) {
                diffs.push(format!(
                    "{name}: From mismatch: python={py_from:?} rust={r_froms:?}"
                ));
            }
        }
        // Compare clean printable subjects (excluding intentionally broken replacement chars / raw non-UTF8 bytes).
        if !py_subj.is_empty()
            && !py_subj.contains('\u{FFFD}')
            && !py_subj.contains("=?")
            && !r_subj.contains('\u{FFFD}')
        {
            subject_checked += 1;
            if r_subj != py_subj {
                diffs.push(format!(
                    "{name}: Subject mismatch: python={py_subj:?} rust={r_subj:?}"
                ));
            }
        }
    }

    assert!(
        from_checked >= 20,
        "expected >= 20 differential From checks, got {from_checked}"
    );
    assert!(
        subject_checked >= 15,
        "expected >= 15 differential Subject checks, got {subject_checked}"
    );
    assert!(
        diffs.is_empty(),
        "Differential mismatches between Rust MIME parser and CPython email ({from_checked} From, {subject_checked} Subject):\n{}",
        diffs.join("\n")
    );
}
