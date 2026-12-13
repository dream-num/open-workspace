# Mail Protocol Conformance and Interoperability Acceptance

This guide documents how Open Workspace verifies the native Rust mail engine (`open-workspace-mail`, [decision 0105](../decisions/0105-native-rust-mail-engine.md)) for RFC protocol conformance, multi-client concurrency, desktop mail client compatibility, and public MX deliverability.

## 1. Automated RFC Conformance and Black-Box Stress Suites (CI)

The Rust workspace tests exercise the protocol implementations. The server installation workflow also runs real Node clients against the compiled Linux mail binary.

| Suite | File | RFCs and Invariants Covered |
| --- | --- | --- |
| MIME & Internationalization | `services/mail/crates/open-workspace-mail-mime/tests/rfc_conformance.rs` | RFC 5322, RFC 2045, RFC 2047 (B/Q encoded-words, adjacent folding, CJK/Emoji), RFC 2231 continuations, GBK / Shift_JIS / ISO-8859-1 / UTF-8 charsets, nested `message/rfc822`, `multipart/related` inline CIDs, Unicode case-folding subject normalization, malformed/fuzz corpus zero-panic guarantee, RFC 3464 DSN `failed`/`delayed` & bounce-loop suppression (`<>`, `mailer-daemon@*`, `Auto-Submitted`). |
| Inbound SMTP & Auth Matrix | `services/mail/crates/open-workspace-mail-smtp-in/tests/rfc_conformance.rs` | RFC 5321 command sequencing (`503`), `RSET`/`NOOP`/`VRFY` (`252` anti-harvesting)/`HELP`, `SIZE` pre-check (`552 5.3.4`), null reverse-path (`<>`), RFC 2920 pipelining, multi-transaction sessions, RFC 5321 §4.5.2 dot-unstuffing, multi-tenant isolation, RFC 7208 SPF (`include`/CIDR/fail), RFC 6376/8463 DKIM (RSA-2048 & Ed25519 + tamper rejection), RFC 7489 DMARC (`p=reject`, `p=quarantine`, relaxed subdomain alignment). |
| Outbound MTA & DKIM | `services/mail/crates/open-workspace-mail-smtp-out/tests/rfc_conformance.rs` | RFC 5321 §4.5.2 outbound dot-stuffing, RFC 3461 `ENVID` `xtext` encoding, mixed per-recipient `250`/`451`/`550` tracking, RFC 3464 DSN emission & null reverse-path bounce-loop prevention, RSA-2048 & Ed25519 DKIM integrity & body/header tamper detection. |
| IMAP4rev1 & Submission 587 | `services/mail/crates/open-workspace-mail-imap/tests/rfc_conformance.rs` | RFC 3501 pre-auth guards, `EXAMINE` `[READ-ONLY]`, RFC 3691 `UNSELECT` vs `CLOSE` silent expunge, `LIST "" ""` delimiter, `CREATE`/`RENAME`/`DELETE` (`INBOX` protected), reversed sequence sets (`3:1`), missing-UID `OK`, `BODY.PEEK` vs `BODY` `\Seen` semantics, RFC 4315 `UIDPLUS` (`APPENDUID`/`COPYUID`/`UID EXPUNGE`), RFC 6851 `UID MOVE`, RFC 7162 `CONDSTORE` `UNCHANGEDSINCE` `[MODIFIED]`, UTF-8 literal CJK `SEARCH`, RFC 6409/4954 Submission `STARTTLS` + 2-step `AUTH PLAIN` + anti-spoofing. |
| Black-Box Multi-Client Stress | `services/mail/crates/open-workspace-mail-imap/tests/blackbox_stress.rs` | 6 concurrent live TLS IMAPS sessions across 2 isolated tenants + active `IDLE` watcher + concurrent `APPEND`/`STORE`/`UID MOVE`/`NOOP`: verifies strictly ascending unique UIDs, zero message loss/duplication across folders, timely `IDLE` `* N EXISTS` wakeups, and zero cross-tenant leakage. |
| Deep IMAP State-Machine & Adversarial Framing | `services/mail/crates/open-workspace-mail-imap/tests/deep_conformance.rs` | Multi-session sequence-number drift across concurrent `EXPUNGE`, cross-session `CONDSTORE` `FETCH (CHANGEDSINCE)`, RFC 7162 §3.1.5 `SEARCH` `MODSEQ` rules, nested `BODYSTRUCTURE` & part-path extraction (`BODY[1.1]`, `BODY[1.2]`, `BODY[2]`, `BODY[2.MIME]`), RFC 6154 `SPECIAL-USE`, RFC 2342 `NAMESPACE`, RFC 2971 `ID`, RFC 7888 `LITERAL+`, RFC 5530 `OVERQUOTA` on `APPEND` & recovery, `SEARCH` date/size/header/modseq matrix, adversarial `{999999999}` `[TOOBIG]` literal rejection, byte-by-byte TCP fragmentation, and malformed/NUL parser fuzz corpus. |
| OpenSPF, ARC & Adversarial SMTP | `services/mail/crates/open-workspace-mail-smtp-in/tests/deep_conformance.rs` | OpenSPF RFC 7208 matrix (IPv6 CIDR, `a`/`mx`/`redirect=`, `~all` softfail, `?all` neutral, §4.6.4 `>10` DNS lookup `permerror`), RFC 8617 ARC chain verification (`arc=pass`, body & `ARC-Seal` tamper rejection), CVE-2011-0411 pipelined plaintext injection before `STARTTLS` (`501 5.5.4`), double `STARTTLS` (`503 5.5.1`), byte-by-byte TCP fragmentation, `552 5.2.2` over-quota inbound rejection, and binary/NUL flood `421` disconnection. |
| Storage Quota & Blob Refcount/GC Concurrency | `services/mail/crates/open-workspace-mail-store/tests/quota_and_blob_gc.rs` | Mailbox `quota_bytes` hard-limit enforcement, `used_bytes` invariance across folder moves and recovery after expunge, shared SHA-256 blob deduplication & refcount isolation across mailboxes, GC grace-period enforcement, and concurrent GC sweep vs. identical-SHA-256 re-ingest race safety on SQLite and PostgreSQL 16. |
| Randomized Multi-Client IMAP Shadow-Model Fuzzer | `services/mail/crates/open-workspace-mail-imap/tests/imaptest_fuzzer.rs` | `imaptest`-style deterministic seeded fuzzer (3 seeds × 200 plus 4 seeds × 500 randomized stateful operations across 3 concurrent TLS sessions) verified continuously against an independent RFC 3501 / 4315 / 6851 / 7162 shadow model tracking per-session sequence snapshots, flags, `MODSEQ`, `STATUS`, `UID MOVE`, and `EXPUNGE`. |
| Desktop Client Replay, MIME Torture & Shared ACL | `services/mail/crates/open-workspace-mail-imap/tests/client_and_acl_hardening.rs` | Port `143` `STARTTLS` + `LOGINDISABLED` enforcement, Mark Crispin-style 4-level MIME Torture Test (nested `message/rfc822` + RFC 3501 §7.4.2 `ENVELOPE` group syntax), Apple Mail / Thunderbird / Outlook command sequence replay (`LSUB`/`SUBSCRIBE`/hierarchical folders), `Shared/` read-only `[NOPERM]` matrix, cross-tenant isolation, live credential revocation kickout, and Submission `587` sender anti-spoofing. |
| Mox-Style Inbound SMTPUTF8 & Scanner Resilience | `services/mail/crates/open-workspace-mail-smtp-in/tests/mox_inbound_hardening.rs` | RFC 6531 `SMTPUTF8` + Punycode international domain delivery, Rspamd malformed-JSON fail-open vs. fail-closed handling, ClamAV malformed/abrupt disconnect fail-closed handling, and RFC 3834 vacation auto-reply loop suppression & per-sender cooldown deduplication. |
| Mox/Postfix-Style Outbound MX Failover & Fault Tolerance | `services/mail/crates/open-workspace-mail-smtp-out/tests/mox_outbound_hardening.rs` | Multi-MX preference failover (`421` primary -> `250` secondary), multiline `451-` / `550-` classification, abrupt TCP disconnect mid-`DATA` retry safety, and RFC 5321 §4.5.3.1.6 `<= 998`-byte wire line-length compliance. |
| Real-Binary Crash Recovery, Full Loop & Python Interop | `services/mail/bin/open-workspace-mail/tests/hardening_interop.rs` | Real `open-workspace-mail` binary `SIGKILL` crash recovery (SQLite WAL, monotonic `UIDVALIDITY`/`UIDNEXT`/`MODSEQ`, FTS5 survival, durable outbox recovery), closed loop (`:25` -> Internal API + IMAPS -> `:587` -> outbound Ed25519 DKIM verify), and heterogeneous black-box cross-implementation verification using Python 3 stdlib `imaplib.IMAP4_SSL`, `smtplib.SMTP` (`STARTTLS`), and `email`. |
| Node.js client interop with `imapflow` and `nodemailer` | `apps/api/src/mail-client-interop.test.ts` | NC-01 through NC-10 exercise IMAP and submission with implicit TLS and STARTTLS, cleartext and spoofing rejection, nested MIME and blind copies, concurrent signed SMTP delivery, IDLE, LITERAL+, UIDPLUS, MOVE, CONDSTORE, UTF-8 search, shared mailbox permissions and password revocation on SQLite. NC-11 through NC-20 cover partial reads, session recovery, sparse UID copies, Unicode labels, conditional writes, sync after expunge, search, calendar invites and read-only mailboxes. |
| Mixed client load | `apps/api/src/mail-client-stress.test.ts` | Concurrent writes, flag search, MOVE races, incremental sync and folder generations on SQLite and PostgreSQL. |
| Public MIME regressions | `services/mail/crates/open-workspace-mail-mime/tests/public_vectors.rs` | Go, go-message, MimeKit, libmime and libqp cases for international subjects, charset handling, transfer encodings and binary integrity. |
| Official OpenSPF RFC 7208 Vector Suite (BSD, test-only) | `services/mail/crates/open-workspace-mail-smtp-in/tests/openspf_official_suite.rs` | Replays all 16 official OpenSPF RFC 7208 YAML scenarios (197 IP-based test vectors from `tests/fixtures/openspf/rfc7208-tests.yml`, BSD-licensed) against `MockDnsResolver` and `mail-auth`: CIDR, IPv6, `include`, `redirect`, `exp`, `exists`, macros, DNS timeout `temperror`, `>10` lookup `permerror`, with documented `mail-auth 0.17.1` Postel-lenient syntax vectors explicitly pinned against regressions. |
| Official CPython `email` Corpus Differential Suite (PSF-2.0 / 0BSD, test-only) | `services/mail/crates/open-workspace-mail-mime/tests/cpython_corpus_differential.rs` | Parses all 48 official CPython `Lib/test/test_email/data/msg_*.txt` real-world and malformed RFC 5322/MIME messages (`tests/fixtures/cpython_email/`) with zero panics and cross-checks `From` addresses and RFC 2047 decoded `Subject` headers differentially against Python 3 stdlib `email.message_from_bytes`. |
| Official Dovecot `imaptest` Script Suite (MIT, test-only) | `services/mail/crates/open-workspace-mail-imap/tests/dovecot_imaptest_suite.rs` | Executes 19 official Dovecot `imaptest` `src/tests/` protocol scripts and `.mbox` corpora (`tests/fixtures/dovecot_imaptest/`, MIT-licensed) against live TLS `ImapServer`: `search-header`, `search-size`, `search-body`, `search-sets`, `search-addresses`, `search-date`, `select`, `fetch`, `fetch-bodystructure`, `fetch-envelope`, `fetch-body`, `fetch-body-mime`, `fetch-body-message-rfc822`, `expunge`, `copy`, `move`, `uidplus`, `close`, and `logout`. |
| Official Apache James MPT IMAP Replay Suite (Apache-2.0, test-only) | `services/mail/crates/open-workspace-mail-imap/tests/james_mpt_replay.rs` | Replays 19 official Apache James MPT `.test` client/server wire transcripts (`tests/fixtures/apache_james_mpt/`, Apache-2.0) against live TLS `ImapServer`, including the 14.8 KiB nested MIME `ComplexMail.test`, `BodyPartialFetch`, `FetchHeaderFields`, `FetchEnvelope`, `FetchSingleMessage`, `Append`, `AppendToSelected`, `Delete`, `ListMailboxes`, `Namespace`, `Noop`, `Check`, `SelectEmpty`, `Status`, `Subscribe`, `Store`, `Copy`, `Move`, and `Expunge`. |

The Node suite uses synthetic messages and the existing test server. The following public test suites informed the additional cases. The repository includes no copied code or fixtures from these suites.

- [go-imap](https://github.com/emersion/go-imap/tree/7a1d26de43ddd32d9044d9e58634ded30abf2c9e/imapclient) inspired byte offsets, STATUS and SEARCH. NC-11, NC-15, NC-17, NC-18 and NC-20 check the resulting bytes, flags and sync state, including two sessions writing from different snapshots.
- [ImapFlow](https://github.com/postalsys/imapflow/blob/13d3429d07822a763cb3e820d0f09679c2c5279d/test/imap-flow-fetch-download-test.ts) inspired NC-12 and NC-13. They split base64 across reads, bound decoded size and stop a FETCH iterator before copying noncontiguous UIDs on the same connection.
- [MailKit](https://github.com/jstedfast/MailKit/blob/master/UnitTests/Net/Imap/ImapClientTests.cs) exercises international folder names. NC-14 uses IMAP4rev1 modified UTF-7 and checks the same labels through Web Mail in both directions. Existing labels keep their stored spelling. An older label saved as a literal encoded string can be renamed through Web Mail.
- Nodemailer's [pool](https://github.com/nodemailer/nodemailer/blob/bbdbf151ade709d915d20f44fd6c12d69b10f600/test/smtp-pool/smtp-pool-reuse-test.ts) and [composer](https://github.com/nodemailer/nodemailer/blob/bbdbf151ade709d915d20f44fd6c12d69b10f600/test/mail-composer/mail-composer-test.ts) inspired NC-16 and NC-19. They check delivery after a rejection and the MIME alternatives and attachment of a calendar request.

Run the suites from the repository root with Node 24 and the workspace dependencies installed. The Node suite uses loopback listeners and the temporary certificates generated by `--test`.

```bash
(cd services/mail && cargo test --workspace --locked -- --test-threads=1 && cargo build --locked --bin open-workspace-mail)
WORKSPACE_MAIL_BIN="$PWD/services/mail/target/debug/open-workspace-mail" WORKSPACE_TEST_REQUIRE_MAIL=1 \
  node --experimental-strip-types --test --test-concurrency=1 apps/api/src/mail-client-*.test.ts
```

### Repeating the mixed load and public regressions

The installation workflow requires the compiled binary. One test process runs SQLite, PostgreSQL and a two-process PostgreSQL scenario in sequence. The default eight batches each contain two SMTP submissions and two IMAP APPENDs to the same Inbox. A separate IMAP session checks the sender's mail. Each message carries a predictable ID and binary payload. Two sessions set different flags on the same messages, then race to move them into different folders. A new session checks each ID, attachment, flag pair, COPYUID mapping and CHANGEDSINCE result. Both source and destination are checked to detect extra deliveries as well as missing mail.

The same clients exercise [Dovecot imaptest](https://github.com/dovecot/imaptest/tree/18439bdcda926c807e38bc4a13da27b1331dc29b/src/tests) scenarios for UIDVALIDITY after rename and delete, and expand `search-flags` to all 243 positive, negative and unconstrained queries over 32 combinations of five system flags. The store tests also force a missing destination and check rollback.

The [public MIME vectors](../../services/mail/crates/open-workspace-mail-mime/tests/fixtures/mail_vectors/LICENSES) pin the upstream revisions and notices. Of 78 subject vectors, 67 use the exact upstream output. Eleven malformed or ambiguous words retain the upstream answer alongside an explicit native expectation. The parser preserves incomplete Q fragments, decodes truncated base64 words separately and uses replacement characters for invalid UTF-8 or decoded controls. The original wire bytes remain available. The transfer tests check 50 encodings of the full byte range and all 7,776 five-token combinations of plain text, escaped bytes, whitespace and soft breaks.

The cluster scenario starts two native daemons with separate ports, one accounts gateway, one PostgreSQL database and one temporary blob directory on the same host. It uses the repository's RESP test server by default. Set `WORKSPACE_TEST_REDIS_URL` to an isolated Valkey instance to exercise real pub/sub. Each run uses a fresh namespace. An IDLE reader on the second node must see an APPEND on the first within five seconds and fetch the original bytes. The [Dovecot expunge2](https://github.com/dovecot/imaptest/blob/18439bdcda926c807e38bc4a13da27b1331dc29b/src/tests/expunge2) UID FETCH and UID STORE cases exercise changes to the other session's sequence numbers. After the concurrent moves, the second daemon stops and the first serves the readback. This covers neither multi-host S3 nor OWS role provisioning.

Choose 4, 8 or 16 writers and 1 to 256 batches. Each group of four has one two-connection SMTP pool and two IMAP writers. The SMTP pools alternate between nodes, and each pair of IMAP writers spans both nodes. Compare the same volume by setting 256, 128 or 64 batches respectively for 1,024 writes. Timing includes client message construction and protocol acknowledgments. The test reports batch p95 and per-operation p50, p95 and p99. The write phase excludes final reconciliation. The independent state model accepts 1 to 128 additional seeds.

```bash
(cd services/mail && WORKSPACE_TEST_MAIL_SEEDS=128 cargo test --locked -p open-workspace-mail-imap --test imaptest_fuzzer -- --test-threads=1 --nocapture)
WORKSPACE_TEST_MAIL_WRITERS=16 WORKSPACE_TEST_MAIL_BATCHES=256 WORKSPACE_TEST_REQUIRE_MAIL=1 \
  WORKSPACE_MAIL_BIN="$PWD/services/mail/target/debug/open-workspace-mail" \
  node --experimental-strip-types --test --test-concurrency=1 apps/api/src/mail-client-stress.test.ts
```

### Measuring APPEND and FETCH

The [C16 APPEND workload](https://github.com/stalwartlabs/benchmarks/blob/5c91044d56e2f9a66c9e9a3c7dbf708482edbd07/scenarios/c/c16-imap-append.yaml) keeps 16 sessions busy independently. The local variant uses ImapFlow and unique fixed-size messages. It starts timing after login and folder creation. Each sample covers one APPEND through its tagged response. Throughput covers the first write through the last acknowledgment, including message generation. After stopping the second daemon, a new connection to the survivor checks every assigned UID and compares every byte. A missing, duplicate or mismatched message fails the test.

Use a release build and a disposable PostgreSQL instance. With no overrides the client suite runs a correctness check with two writes per connection. For a 10,000-message run use the following command from the repository root.

```bash
(cd services/mail && cargo build --release --locked --bin open-workspace-mail)
WORKSPACE_MAIL_BIN="$PWD/services/mail/target/release/open-workspace-mail" WORKSPACE_TEST_REQUIRE_MAIL=1 \
  WORKSPACE_TEST_MAIL_MODE=cluster WORKSPACE_TEST_MAIL_USERS=16 WORKSPACE_TEST_MAIL_KIB=4 \
  WORKSPACE_TEST_MAIL_APPENDS=625 WORKSPACE_TEST_MAIL_READS=100 \
  node --experimental-strip-types --test --test-concurrency=1 apps/api/src/mail-client-benchmark.test.ts
```

Choose `cluster`, `postgres` or `sqlite`. Set users to 1 for contention on one folder or 16 for independent mailboxes. Sizes are 4, 64 or 1024 KiB. APPENDS is per connection, up to 10,000 per session or 4 GiB of raw mail in total, whichever comes first. Allow additional space for metadata and the database log. READS repeats two patterns from [C17](https://github.com/stalwartlabs/benchmarks/blob/5c91044d56e2f9a66c9e9a3c7dbf708482edbd07/scenarios/c/c17-imap-mixed.yaml) on the first mailbox, a flags sync of up to 1,000 messages and a single body fetch. Use one user and 64 writes per connection to fill the window.

Record p50, p95, p99, maximum, sample count and rate for each run. Alternate builds at least three times, keep storage durability and hardware fixed and report the median and spread. This regression uses no discarded warmup and a synthetic body. For public comparisons use the [upstream generator](https://github.com/stalwartlabs/benchmarks/tree/5c91044d56e2f9a66c9e9a3c7dbf708482edbd07/loadgen) with its corpus, warmup, sample counts and separate load hosts. [C03 SMTP](https://github.com/stalwartlabs/benchmarks/blob/5c91044d56e2f9a66c9e9a3c7dbf708482edbd07/scenarios/c/c03-smtp-in-throughput.yaml) and C17 use scheduled arrivals. Report only valid steps with at most 0.1% errors, SMTP p99 below one second and each applicable IMAP phase p99 below 500 ms. Keep rejected mail, failed steps and generator saturation visible. Timing is diagnostic in CI.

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
