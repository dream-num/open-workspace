# OWASP ASVS Level 2 Self-Review (BP49)

**Baseline:** OWASP Application Security Verification Standard (ASVS) v4.0.3, Level 2  
**Requirements:** `SEC-001`, `SEC-002`, `SEC-AT-01` ([requirements-business-plus.md](../requirements-business-plus.md#security-review-bp49))  
**Date:** 2026-12-05  
**Next step:** Independent outside security review chosen by the repository owner (tracked in `#1154`). Per `AGENTS.md`, any security findings discovered during review are fixed in code or reported privately to the owner and are never disclosed in public issues.

## Scope & Methodology

This self-review verified the server runtime (`apps/api`), shared platform libraries (`platform/core`, `platform/server-core`, `platform/database`, `platform/client-core`), protocol adapters (`protocols/http`, `protocols/mcp`, `protocols/a2a`, `protocols/ag-ui`), storage connector (`connectors/storage`), and core security-sensitive modules (`modules/identity`, `modules/authorization`, `modules/organization`, `modules/drive`, `modules/office`, `modules/sites`, `modules/admin`, `modules/mail`, `modules/calendar`, `modules/recording`, `modules/models`, `modules/rtc`).

Every chapter below maps verified ASVS Level 2 controls to exact code paths and automated regression tests, followed by residual architectural notes prepared for the external reviewer (`#1154`).

---

## Chapter-by-Chapter Control Matrix (V1–V14)

### V1 — Architecture, Design, and Threat Modeling

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Strict package & module boundaries | Package dependency matrix, acyclic graph, client/server separation, and zero cross-module imports enforced statically by `scripts/boundaries.mjs` (invoked by `pnpm check`). | `scripts/boundaries.test.mjs`, `pnpm check` |
| No arbitrary client-supplied code execution | Programs operate on documents and workspace state through typed capabilities with named inputs ([decision 0002](../decisions/0002-document-tools.md)). | `scripts/capabilities.mjs`, `apps/api/src/catalog.test.ts` |
| Centralized secrets & key separation | Secrets sealed with AES-256-GCM via `platform/server-core/src/config/sealer.ts` and `secrets.ts`; purpose-separated HMAC keys derived for Sites frame tickets (`modules/sites/server/index.ts`), journals (`platform/server-core/src/operations/journal.ts`), and task credentials (`modules/identity/server/index.ts`). | `platform/server-core/src/config/config.test.ts`, `apps/api/src/sites.test.ts` |
| Single authorization & identity entry point | Every HTTP route (`allow`, `signedIn`), capability (`protocols/http`, `protocols/mcp`), live WebSocket (`apps/api/src/live.ts`), and collaboration endpoint authenticates via `IDENTITY` (`platform/server-core/src/identity.ts`). | `apps/api/src/security-asvs.test.ts`, `apps/api/src/live.test.ts`, `apps/api/src/agent-admission.test.ts` |

### V2 — Authentication

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Memory-hard password hashing | `crypto.scrypt` with OWASP floor parameters (`N = 2^17`, `r = 8`, `p = 1`, 16-byte random salt, 32-byte key, NFKC normalization), concurrency gating (max 2 concurrent derivations), constant-time verification (`timingSafeEqual`), and equal-work stand-in verification for unknown accounts (`modules/identity/server/password.ts`). | `modules/identity/server/credentials.test.ts`, `modules/identity/server/password-policy.test.ts` |
| Password policy & breach/common list | Configurable min/max length (8–128), common/trivial/personal password rejection, password history reuse prevention, expiry, and next-sign-in enforcement (`modules/identity/server/password.ts`, `password-policy.ts`, `own-accounts.ts`). | `apps/api/src/password-policy.test.ts`, `apps/api/src/own-accounts.test.ts` |
| Phishing-resistant WebAuthn passkeys & hardware security keys | Native `node:crypto` WebAuthn registration and assertion verification, single-use challenges, user verification (`UV`) check, origin/RP ID binding, and optional non-synced hardware key enforcement (`modules/identity/server/webauthn.ts`, `sign-in-requirements.ts`). | `modules/identity/server/credentials.test.ts`, `apps/api/src/sign-in-requirements.test.ts` |
| TOTP 2FA & one-time recovery codes | RFC 6238 TOTP (20-byte random secret sealed at rest, constant-time window check, replay step tracking) + 10 single-use 80-bit recovery codes stored as SHA-256 (`modules/identity/server/totp.ts`, `own-accounts.ts`). | `modules/identity/server/credentials.test.ts`, `apps/api/src/own-accounts.test.ts` |
| Brute-force & credential stuffing protection | Per-account (hashed key) and per-IP exponential backoff lockout (`identity.credentialAttempts`, `identity.credentialLockoutSeconds`, 429 + `Retry-After`) shared across passwords, 2FA codes, recovery links, and service accounts (`modules/identity/server/attempts.ts`). | `apps/api/src/own-accounts.test.ts`, `apps/api/src/service-accounts.test.ts` |
| Single-use recovery links & OIDC/SAML SSO | Recovery links stored as SHA-256 hashes, atomically consumed once, ending all other sessions. Certified `openid-client` OIDC with PKCE/state/nonce; zero-dependency strict XML/XMLDSig SAML 2.0 SP rejecting DTD/XXE, SHA-1, weak transforms, and XSW duplicate IDs (`modules/identity/server/oidc.ts`, `saml-xml.ts`, `sso-providers.ts`). | `apps/api/src/sso.test.ts`, `modules/identity/server/saml.test.ts`, `apps/api/src/own-accounts.test.ts` |

### V3 — Session Management

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| High-entropy tokens & hashed storage | 256-bit `randomBytes(32)` session tokens stored solely as SHA-256 digests in the database (`modules/identity/server/index.ts`). | `apps/api/src/own-accounts.test.ts`, `apps/api/src/session-control.test.ts` |
| Hardened cookie attributes | `Path=/; HttpOnly; SameSite=Lax`, plus `Secure` and `__Host-` cookie prefix over HTTPS (`platform/server-core/src/cookies.ts`, `modules/identity/server/index.ts`). | `apps/api/src/security-asvs.test.ts`, `modules/identity/server/index.ts` |
| Session lifetimes & administrator revocation | Organization-scoped `identity.sessionMaxHours` (default 14 days, 1h–30d) and `identity.appSessionMaxHours` (default 16h); fail-closed when unreadable; admin per-session and org-wide sign-out (`ADP-003`) invalidating sessions, refreshes, queued tasks, and embed frames (`modules/identity/server/session-control.ts`, `index.ts`). | `apps/api/src/session-control.test.ts`, `apps/api/src/embedding.test.ts` |
| OIDC Back-Channel Logout & OAuth refresh token rotation | OpenID Connect Back-Channel Logout 1.0 ends all sessions and app tokens for the subject (`modules/identity/server/back-channel.ts`, `index.ts`). OAuth 2.1 refresh tokens rotate on every use; replay revokes the entire grant (`modules/identity/server/apps.ts`). | `modules/identity/server/back-channel.test.ts`, `apps/api/src/apps.test.ts`, `apps/api/src/identity-signin-oauth-audit.test.ts` |
| Sign-out & session fixation prevention | Fresh session token minted at every sign-in; `POST /workspace-api/sign-out` deletes server-side session record, expires cookie, and enforces same-origin (`modules/identity/server/index.ts`). | `apps/api/src/security-asvs.test.ts`, `apps/api/src/sign-in-service.test.ts` |

### V4 — Access Control

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Universal enforcement & fail-closed default | Every protected route uses `allow()`/`signedIn()`; every capability runs through `CapabilityRegistry.execute` (`platform/server-core/src/capabilities.ts`), checking authentication, organization membership, scopes, module enablement, resource authorization, agent policy, and grant items on every call. | `apps/api/src/security-asvs.test.ts`, `apps/api/src/agent-admission.test.ts` |
| Resource-level authorization & tenant isolation | Centralized `AUTHORIZATION` service (`modules/authorization/server/service.ts`) enforces workspace scoping, folder ceilings, organization floors, trusted partner domains, and atomic move checks ([decision 0047](../decisions/0047-authorization-reads-in-file-transactions.md)). Non-members receive 403/404 without cross-tenant metadata leakage. | `apps/api/src/security-asvs.test.ts`, `modules/authorization/server/service.test.ts`, `apps/api/src/sharing.test.ts`, `apps/api/src/drive-sharing-moves.test.ts`, `apps/api/src/developer-access.test.ts` |
| Per-resource OAuth/agent delegation & step-up confirmation | RFC 9396 `authorization_details` server-side grants, fingerprinted one-time confirmations (`AGP-031`), review-gated document worktrees (`AGP-050`–`AGP-053`), and protected-file browser proof-of-possession (`ENT-022`, `modules/authorization/server/protection.ts`, `modules/identity/server/browsers.ts`). | `apps/api/src/grant-items.test.ts`, `apps/api/src/protected-files.test.ts`, `modules/authorization/server/protection.test.ts`, `apps/api/src/worktree.test.ts` |
| CSRF & cross-origin defense | Global `onRequest` hook in `apps/api/src/server.ts` rejects cross-origin browser `Origin` headers on all state-changing HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`) in both accounts and local modes (exempting only SAML 2.0 ACS and OIDC RP-Initiated Logout which apply protocol-specific checks). Live WebSocket (`apps/api/src/live.ts`), Voice (`modules/models/server/voice.ts`), and RTC signaling (`modules/rtc/server/signaling.ts`) reject foreign `Origin` headers without trusting spoofed `X-Forwarded-Host`. | `apps/api/src/security-asvs.test.ts`, `apps/api/src/live.test.ts`, `apps/api/src/voice.test.ts` |

### V5 — Validation, Sanitization, and Encoding

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Strict schema validation & prototype pollution defense | All capabilities validate inputs against JSON Schema with Ajv (`platform/server-core/src/capabilities.ts`). Fastify's `secure-json-parse` rejects `__proto__` and `constructor.prototype` JSON payloads with HTTP 400 (`apps/api/src/server.ts`). | `apps/api/src/security-asvs.test.ts`, `platform/server-core/src/capabilities.test.ts` |
| SQL injection defense | All SQL lives exclusively in `platform/database/src/` and uses bound positional parameters (`$1`, `$2`, ...) on both SQLite (`libsql`) and PostgreSQL (`pg`). Zero user values are interpolated into SQL strings. | `platform/database/src/**/*.test.ts`, `scripts/boundaries.mjs` |
| CSV formula injection neutralization | Audit CSV exports (`modules/admin/server/work.ts`), report exports (`modules/admin/server/reports.ts`), and Sites sheet CSV downloads (`modules/sites/server/bindings.ts`) neutralize leading `=`, `+`, `-`, `@`, `\t`, `\r` cells. | `apps/api/src/admin-reports.test.ts`, `apps/api/src/sites.test.ts` |
| HTML & active content sandboxing | Sites pages serve exclusively from a separate `WORKSPACE_SITES_ORIGIN` hostname with strict CSP (`sandbox allow-scripts`, `default-src 'none'`, `connect-src 'none'`, `object-src 'none'`, `form-action 'none'`, `frame-ancestors <workspace>`) and zero workspace cookies (`modules/sites/server/origin.ts`, `apps/api/src/server.ts`). Uploaded/mounted Drive binary content (`modules/drive/server/index.ts`), brand assets (`modules/admin/server/brand.ts`), and Takeout archives (`modules/admin/server/data-export.ts`) send `Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, and `Content-Disposition: attachment` for active markup MIME types. | `apps/api/src/security-asvs.test.ts`, `apps/api/src/sites.test.ts`, `apps/api/src/brand.test.ts`, `apps/api/src/data-export.test.ts` |
| Open redirect prevention | Sign-in `return` parameters are constrained to in-app hash paths (`inside()` in `modules/identity/server/index.ts`); OAuth redirect URIs and OIDC logout URIs enforce exact registered matching (`modules/identity/server/apps.ts`, `openid.ts`). | `apps/api/src/apps.test.ts`, `apps/api/src/sign-in-service.test.ts` |

### V6 — Stored Cryptography

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Authenticated encryption at rest | AES-256-GCM with fresh 96-bit CSPRNG IV and 128-bit authentication tag (`platform/server-core/src/config/sealer.ts`). Key files created with mode `0600` (`flag: "wx"`). | `platform/server-core/src/config/config.test.ts` |
| Cryptographic randomness & constant-time comparisons | All tokens, nonces, salts, PKCE verifiers, and webhook secrets use `node:crypto` `randomBytes`; secret, digest, TOTP, and webhook signature checks use `timingSafeEqual`. | `modules/identity/server/credentials.test.ts`, `platform/server-core/src/subscriptions/webhooks.test.ts` |
| OIDC signing key lifecycle | RSA signing keys sealed at rest via `SECRETS`, rotated on schedule (`identity.signingKeyRotationDays`) or immediately via `identity.signingkey.rotate` (`modules/identity/server/openid.ts`). | `apps/api/src/sign-in-service.test.ts` |

### V7 — Error Handling and Logging

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Sanitized error responses | Global Fastify `setErrorHandler` (`apps/api/src/server.ts`) and MCP tool error handler (`protocols/mcp/src/mcp.ts`) log full diagnostics server-side while returning generic `{ code: "internal", message: "An internal error occurred." }` with `Cache-Control: no-store` to clients — never exposing stack traces, SQL fragments, file paths, or secrets. | `apps/api/src/security-asvs.test.ts` |
| Secret & PII redaction in logs | Structured logger (`apps/api/src/logs.ts`) drops `req`/`res`/`headers` from Fastify logs, strips database driver `detail` fields in `errorFields()`, redacts sensitive field keys (`password`, `secret`, `token`, `cookie`, `authorization`, `privateKey`), and masks URL passwords, `Bearer`/`Basic` credentials, `owj_*`, `owe_*`, `whsec_*`, and session/auth cookies (`__Host-ow_*`, `ow_session`, etc.). | `apps/api/src/logs.test.ts`, `apps/api/src/security-asvs.test.ts` |
| Tamper-evident audit trail & off-machine journal | Every command, refusal, revocation, download, and sign-in is audited with `requestId`, `actor`, `delegation`, and `operation` (`platform/server-core/src/audit.ts`, `capabilities.ts`); revocations mirror to an HMAC-chained off-machine journal (`platform/server-core/src/operations/journal.ts`, [decision 0045](../decisions/0045-restore-keeps-revocations.md)). | `apps/api/src/audit-first.test.ts`, `apps/api/src/identity-signin-oauth-audit.test.ts` |

### V8 — Data Protection

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| No caching of sensitive API responses | `Cache-Control: no-store` enforced by default on all `/workspace-api/*`, `/universer-api/*`, capability POST, and hijacked MCP responses (`apps/api/src/server.ts`, `protocols/http/src/http.ts`, `protocols/mcp/src/mcp.ts`), while preserving explicit `immutable` policies for public content-addressed assets. | `apps/api/src/security-asvs.test.ts`, `apps/api/src/brand.test.ts` |
| Protected files zero-offline-storage | Protected sheets disable offline editing and local cache, forbid drafts, and require fresh browser proof-of-possession (`ENT-020`–`ENT-027`, `modules/authorization/server/protection.ts`). | `apps/api/src/protected-files.test.ts`, `modules/authorization/server/protection.test.ts` |
| Takeout export secret exclusion | Organization data export (`modules/admin/server/data-export.ts`, `platform/server-core/src/data-export.ts`) excludes `type: "secret"` settings and enforces `assertNoSensitiveFields` before archiving, with archive byte/entry caps and automatic expiry purge. | `apps/api/src/data-export.test.ts` |
| Safe restore hold | Restored installations start in hold mode, invalidate all sessions/tokens/browser approvals, replay post-backup revocations from the journal, and block outbound deliveries until released (`platform/server-core/src/operations/restore.ts`). | `platform/server-core/src/operations/restore.test.ts` |

### V9 — Communications

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Encrypted connections & HSTS | Organization setting `identity.requireEncryptedConnections` (`ADP-030`) refuses non-TLS sign-ins, OAuth exchanges, session checks, HTTP API, and MCP calls; emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` over verified TLS. `X-Forwarded-Proto` is honored strictly from `WORKSPACE_TRUSTED_PROXIES` IPs/CIDRs (`platform/server-core/src/transport.ts`, `apps/api/src/server.ts`). | `apps/api/src/encrypted-connections.test.ts`, `apps/api/src/security-asvs.test.ts` |
| Local CA private-IP constraints | Local HTTPS for bare private-IP LAN trials (`OPS-001`) discards the root CA private key after issuing an intermediate CA constrained by X.509 `NameConstraints` to the configured private IPs/local hostnames; public domains and unrelated IPs are rejected (`platform/server-core/src/tls/lan.ts`, `certificate.ts`, `enrollment.ts`). | `platform/server-core/src/tls/enrollment.test.ts`, `platform/server-core/src/tls/lan.test.ts` |

### V10 & V11 — Malicious Code & Business Logic

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Dependency provenance & license policy | Public npm releases only ([decision 0005](../decisions/0005-public-releases-only.md)), lockfile-pinned, and automated license/inventory verification (`scripts/licenses.mjs` in `pnpm check`, [licenses.md](../licenses.md)). | `pnpm check` |
| Idempotency & optimistic concurrency | Commands support bounded `Idempotency-Key` receipts (`platform/server-core/src/idempotency.ts`); settings, files, bookings, and document saves enforce expected versions/revisions to prevent replay and race conditions. | `apps/api/src/embedding.test.ts`, `apps/api/src/calendar-scheduling.test.ts` |

### V12 — Files and Resources

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Path traversal & symlink protection | Blob storage validates every area and object key against `BLOB_KEY = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/` (`platform/server-core/src/storage.ts`, `storage.memory.ts`) and opens local files with `O_NOFOLLOW` (`connectors/storage/local.ts`). Archive paths are normalized and traversal-rejected (`platform/server-core/src/data-export.ts`). | `apps/api/src/security-asvs.test.ts`, `connectors/storage/storage.test.ts`, `apps/api/src/data-export.test.ts` |
| Upload size & integrity limits | Configurable `files.maxUploadMegabytes`, `WHOLE_FILE` route body limits, and SHA-256 verification on upload commit (`modules/drive/server/index.ts`, `connectors/storage/local.ts`). | `apps/api/src/uploads.test.ts` |
| SSRF & DNS rebinding protection | Outbound webhooks, outside transports, SSO OIDC issuers, and kept sockets enforce HTTPS-only URLs without credentials, block loopback, link-local (`169.254.0.0/16`, `fe80::/10`), multicast, reserved, IPv4-mapped/NAT64 IPv6, and private ranges (unless explicitly permitted for webhooks), resolve DNS via `guardedLookup` per connection without following redirects, and cap response body sizes (`platform/server-core/src/subscriptions/webhooks.ts`, `kept-connections.ts`). | `platform/server-core/src/subscriptions/webhooks.test.ts`, `apps/api/src/sso.test.ts` |

### V13 — API and Web Service

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| HTTP / MCP capability parity | Every action is declared once in `CapabilityRegistry` and served with identical authentication, authorization, schema validation, and audit pipeline over HTTP (`protocols/http`) and MCP (`protocols/mcp`), with administrative tools excluded from MCP unless `workspace.mcpAdministration` is enabled. | `scripts/capabilities.mjs`, `apps/api/src/security-asvs.test.ts`, `tests/programs.spec.ts` |
| DNS rebinding protection on MCP | MCP endpoint validates `Host` against configured allowlist and enables `StreamableHTTPServerTransport` DNS rebinding protection (`protocols/mcp/src/mcp.ts`). | `apps/api/src/agents.test.ts`, `apps/api/src/security-asvs.test.ts` |
| Security response headers | Consistent baseline headers across HTTP API, MCP, embed frames, and SPA responses (`X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `X-Frame-Options`, `Content-Security-Policy`, `Cache-Control: no-store`, conditional HSTS) while preserving portal iframe embedding for `/embed/*` (`apps/api/src/server.ts`). | `apps/api/src/security-asvs.test.ts`, `tests/embed.spec.ts` |

### V14 — Configuration

| Control Area | Verified Implementation | Automated Verification |
| --- | --- | --- |
| Centralized configuration & fail-closed startup | All environment variables start with `WORKSPACE_` and are parsed in `platform/server-core/src/config.ts` and `config/loader.ts`. Invalid `WORKSPACE_AUTH`, database settings, unknown modules, or invalid URLs throw `SettingError` and abort startup rather than falling back to open access. | `platform/server-core/src/config.test.ts`, `apps/api/src/server.test.ts` |
| Safe test-hook gating | Testing routes and fixtures register strictly when `WORKSPACE_TESTING=1` is set and are absent in production startups. | `apps/api/src/server.ts`, `modules/identity/server/index.ts` |

---

## Residual Scope & Handoff Notes for Outside Security Reviewer (`#1154`)

The following architectural boundaries and deferred items are explicitly documented so the independent reviewer chosen in `#1154` can focus depth where it matters most:

1. **Markdown-to-Smart-Doc Compilation Boundary (`modules/office/server/tools/docs.ts`)**: `newSmartDocument()` transforms Markdown through `@univer-cli/doc-markdown-facade` before applying Facade calls to a headless Univer instance. Recommend reviewing this compilation boundary with the outside reviewer and evaluating worker/sandbox isolation or direct AST/Facade invocation as `@univer-cli/doc-markdown-facade` evolves.
2. **Main SPA Content-Security-Policy**: API routes, Sites origin (`/t/*`), Drive uploaded bytes, brand images, Takeout downloads, and installation sign-in enforce strict CSP headers, and non-embed web routes enforce `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `Permissions-Policy`. Full strict `script-src` CSP on the main Univer SPA (`apps/web`) depends on Univer canvas/worker runtime requirements and should be evaluated with the external reviewer across Chrome, Edge, Firefox, and Safari (BP39).
3. **External Integrations & Optional Services**: External connectors (Gmail/M365 OAuth, CRM/GitHub connectors, external chat platforms, native `open-workspace-mail`, Meet media/TURN) are validated against local stand-ins in CI; production deployment review should include TLS/network segmentation between `apps/api`, PostgreSQL, Valkey, S3, `open-workspace-mail`, and the media service.
4. **Rate Limiting Beyond Authentication**: Authentication endpoints (password, 2FA, recovery links, service account credentials) enforce database-backed per-account and per-IP exponential backoff (`modules/identity/server/attempts.ts`). General API/edge flood rate limiting is expected at the reverse proxy or gateway layer for internet-exposed deployments.
5. **Private Disclosure Process**: Any vulnerability identified by the outside reviewer is reported privately to the repository owner and never filed in public GitHub issues.
