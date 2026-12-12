# Mail Protocol Conformance and Interoperability Acceptance

This guide documents how Open Workspace verifies the native Rust mail engine (`open-workspace-mail`, [decision 0105](../decisions/0105-native-rust-mail-engine.md)) for RFC protocol conformance, multi-client concurrency, desktop mail client compatibility, and public MX deliverability.

## 1. Automated RFC Conformance and Black-Box Stress Suites (CI)

Every pull request executes these clean-room Apache-2.0 conformance suites inside `services/mail` via `cargo test --workspace --locked`:

| Suite | File | RFCs and Invariants Covered |
| --- | --- | --- |
| MIME & Internationalization | `services/mail/crates/open-workspace-mail-mime/tests/rfc_conformance.rs` | RFC 5322, RFC 2045, RFC 2047 (B/Q encoded-words, adjacent folding, CJK/Emoji), RFC 2231 continuations, GBK / Shift_JIS / ISO-8859-1 / UTF-8 charsets, nested `message/rfc822`, `multipart/related` inline CIDs, Unicode case-folding subject normalization, malformed/fuzz corpus zero-panic guarantee, RFC 3464 DSN `failed`/`delayed` & bounce-loop suppression (`<>`, `mailer-daemon@*`, `Auto-Submitted`). |
| Inbound SMTP & Auth Matrix | `services/mail/crates/open-workspace-mail-smtp-in/tests/rfc_conformance.rs` | RFC 5321 command sequencing (`503`), `RSET`/`NOOP`/`VRFY` (`252` anti-harvesting)/`HELP`, `SIZE` pre-check (`552 5.3.4`), null reverse-path (`<>`), RFC 2920 pipelining, multi-transaction sessions, RFC 5321 §4.5.2 dot-unstuffing, multi-tenant isolation, RFC 7208 SPF (`include`/CIDR/fail), RFC 6376/8463 DKIM (RSA-2048 & Ed25519 + tamper rejection), RFC 7489 DMARC (`p=reject`, `p=quarantine`, relaxed subdomain alignment). |
| Outbound MTA & DKIM | `services/mail/crates/open-workspace-mail-smtp-out/tests/rfc_conformance.rs` | RFC 5321 §4.5.2 outbound dot-stuffing, RFC 3461 `ENVID` `xtext` encoding, mixed per-recipient `250`/`451`/`550` tracking, RFC 3464 DSN emission & null reverse-path bounce-loop prevention, RSA-2048 & Ed25519 DKIM integrity & body/header tamper detection. |
| IMAP4rev1 & Submission 587 | `services/mail/crates/open-workspace-mail-imap/tests/rfc_conformance.rs` | RFC 3501 pre-auth guards, `EXAMINE` `[READ-ONLY]`, RFC 3691 `UNSELECT` vs `CLOSE` silent expunge, `LIST "" ""` delimiter, `CREATE`/`RENAME`/`DELETE` (`INBOX` protected), reversed sequence sets (`3:1`), missing-UID `OK`, `BODY.PEEK` vs `BODY` `\Seen` semantics, RFC 4315 `UIDPLUS` (`APPENDUID`/`COPYUID`/`UID EXPUNGE`), RFC 6851 `UID MOVE`, RFC 7162 `CONDSTORE` `UNCHANGEDSINCE` `[MODIFIED]`, UTF-8 literal CJK `SEARCH`, RFC 6409/4954 Submission `STARTTLS` + 2-step `AUTH PLAIN` + anti-spoofing. |
| Black-Box Multi-Client Stress | `services/mail/crates/open-workspace-mail-imap/tests/blackbox_stress.rs` | 6 concurrent live TLS IMAPS sessions across 2 isolated tenants + active `IDLE` watcher + concurrent `APPEND`/`STORE`/`UID MOVE`/`NOOP`: verifies strictly ascending unique UIDs, zero message loss/duplication across folders, timely `IDLE` `* N EXISTS` wakeups, and zero cross-tenant leakage. |

Run the full conformance matrix locally:

```bash
cd services/mail
cargo test --workspace --locked -- --test-threads=1
```

## 2. External Black-Box `imaptest` Stress Run (Optional Operator Check)

When [Dovecot `imaptest`](https://github.com/dovecot/imaptest) is installed on a staging host, run our black-box wrapper against a dedicated test mailbox on `:993`:

```bash
IMAP_HOST=127.0.0.1 \
IMAP_PORT=993 \
IMAP_USER=imaptest@example.com \
IMAP_PASS='<app-password>' \
IMAP_CLIENTS=8 \
IMAP_SECS=60 \
bash services/mail/scripts/run-imaptest.sh
```

Acceptance criteria:
- Zero `Error:` or protocol framing mismatch lines in `imaptest` output.
- Zero server panics or leaked file descriptors during and after the run.
- `UIDVALIDITY` remains constant and `STATUS INBOX (MESSAGES)` matches the final client count.

## 3. Desktop Mail Client Interoperability Checklist

Before cutting over a production domain (see [mail-cutover.md](mail-cutover.md)), verify an app password created via `mail.app.password.create` against:

| Client | Protocol & Ports | Verified Flows |
| --- | --- | --- |
| Mozilla Thunderbird | IMAPS `993` (SSL/TLS) + Submission `587` (STARTTLS) | Folder discovery (`SPECIAL-USE`), CJK subject/filename attachment send & receive, `IDLE` instant push, archive/move/delete, reply/forward threading, read-only shared mailbox under `Shared/`. |
| Apple Mail (macOS / iOS) | IMAPS `993` (SSL/TLS) + Submission `465` (SSL/TLS) or `587` (STARTTLS) | Account auto-probe, inline `cid:` image rendering, `.ics` calendar invite attachment display, Drafts sync, `CONDSTORE` fast flag sync across devices. |
| Microsoft Outlook | IMAPS `993` (SSL/TLS) + Submission `587` (STARTTLS) | Login via `AUTH PLAIN`, Sent copy deduplication, multi-recipient To/Cc/Bcc send (Bcc stripped from recipient wire copies), `UID MOVE` to Trash/Archive. |

## 4. Public MX Deliverability Acceptance Checklist

With DNS records (`MX`, `SPF`, `DKIM` Ed25519 + RSA-2048 selector, `DMARC`, matching `PTR`/rDNS, and valid CA-signed TLS certificate) published for a staging domain:

1. **Outbound to Gmail, Outlook.com, QQ Mail, and 163 Mail**:
   - Inspect `Authentication-Results` on each receiving provider: confirm `spf=pass`, `dkim=pass`, and `dmarc=pass`.
   - Confirm landing in Primary/Inbox (not Spam) with TLS transport (`ESMTPS`).
   - Confirm UTF-8 CJK subjects, HTML + plain alternatives, inline images, and Chinese attachment filenames (`RFC 2231`) render cleanly.
2. **Inbound from Gmail, Outlook.com, QQ Mail, and 163 Mail**:
   - Confirm `open-workspace-mail` `:25` negotiates `STARTTLS`, prepends `Authentication-Results` (`spf=pass`, `dkim=pass`, `dmarc=pass`), and delivers to the recipient's Inbox with real-time Web Mail SSE and IMAP `IDLE` arrival.
3. **Bounce & Retry Handling**:
   - Send to a known nonexistent address on an external test domain; verify `550` bounce status in `mail.delivery.get`, `mail.admin.delivery.search`, and receipt of a single RFC 3464 DSN with no bounce loop.
