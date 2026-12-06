# Internet-Trial Security Threat Model & Pre-Trial Review (BP64 Step S.3)

**Scope:** Public-internet trial exposure of Open Workspace (BP64 Step S.3, complementing the [OWASP ASVS Level 2 Self-Review](asvs-l2-review.md))  
**Date:** 2026-12-06  
**Automated regression suite:** `apps/api/src/internet-trial-security.test.ts` (dual-DB: SQLite + PostgreSQL), `apps/api/src/security-asvs.test.ts`, `apps/api/src/pending-changes-bp60.test.ts`

---

## 1. System Trust Boundaries & Attack Surface

Moving a self-hosted Open Workspace deployment from an internal LAN trial ([trial.md](../guides/trial.md)) to a public-internet domain exposes six distinct external entry points alongside authenticated user/API traffic:

```mermaid
flowchart LR
  Internet["Untrusted Internet Callers & External Services"]
  subgraph Edge["Public Entry Points (Six Audited Surfaces)"]
    E1["1. Incoming Webhooks (BP52 Step C)"]
    E2["2. Public Forms (BP56)"]
    E3["3. Outside MCP & A2A Agents (ADR 0055)"]
    E4["4. Outside Chat Platforms (7 Connectors)"]
    E5["5. Sites Published Pages (Separate Origin)"]
    E6["6. Voice & Live Channels (WS / SSE)"]
  end
  subgraph Core["Workspace Server Core"]
    Auth["Identity & Single Authorization Service"]
    SSRF["SSRF Guard (checkAddress / guardedLookup)"]
    PI["Prompt-Injection Gate (Part N.5)"]
    Secrets["Sealed Secrets (AES-256-GCM) & Log Masking"]
    DB["SQLite / PostgreSQL"]
  end
  Internet --> E1 & E2 & E3 & E4 & E5 & E6
  E1 & E2 & E4 & E6 --> Auth
  E3 & E4 --> SSRF
  E3 & E4 --> PI
  E1 & E2 & E3 & E4 & E5 & E6 --> Secrets --> DB
```

**Trust boundaries:**
- **TB-1 (Public Internet -> Workspace HTTP/WS Edge):** Unauthenticated external callers reaching incoming webhooks, public forms, chat-platform event endpoints, and public Sites frames. Every unauthenticated route must enforce cryptographic verification or abuse protection, strict body-size limits, per-IP rate limiting, and sanitized error responses.
- **TB-2 (Workspace Server -> External Network):** Outbound HTTP/HTTPS and WebSocket connections initiated for external MCP servers, A2A agents, chat-platform APIs, webhooks, and Discord Gateway. Must enforce public HTTPS/WSS destinations, private-IP / IPv6-mapped / DNS-rebinding refusal, and redirect re-validation.
- **TB-3 (Untrusted External Content -> Agent / Secretary Reasoning):** External emails, shared documents, chat messages, and outside-connector outputs consumed by Copilot and the Workspace Agent. Untrusted data must never act as instructions, trigger automatic privileged actions, or bypass AP3 confirmations.
- **TB-4 (Agent-Authored HTML -> Browser DOM):** User/agent-authored HTML rendered by Sites must never share the workspace origin, cookies, or unrestricted script/network capabilities.
- **TB-5 (Organization & User Isolation):** Every authenticated route, capability, WebSocket, and SSE stream must enforce organization membership, scopes, resource authorization, and CSRF/CSWSH origin checks.

---

## 2. STRIDE Threat Model Across the Six Internet Entry Points

### 2.1 Entry Point 1 — Incoming-Webhook Flow Starter (BP52 Step C)

**Surface:** `POST /workspace-api/automation/incoming/:token` (`modules/automation/server/incoming-webhooks.ts`, `modules/automation/server/index.ts`, `modules/automation/contracts/incoming-webhooks.ts`).

| STRIDE | Threat | Verified Control & Code Path |
| --- | --- | --- |
| **Spoofing** | Forged webhook delivery triggering an internal flow without the signing secret. | Constant-time HMAC verification (`timingSafeEqual` in `verifyStandardWebhooksSignature` & `verifyProviderHmacSignature`, `modules/automation/server/incoming-webhooks.ts`) against exact raw request bytes. Secrets are sealed via AES-256-GCM (`SECRETS`) and stored hashed by endpoint token (`sha256Hex`). Rotating a secret immediately invalidates the prior secret. |
| **Tampering** | Replay of a captured valid signed delivery, or prototype-pollution / deeply nested JSON payload. | Standard Webhooks enforces a ±5-minute (`300s`) canonical Unix timestamp freshness window plus persistent replay-ID deduplication (`REPLAY_TTL_MS`). Provider HMAC mode supports timestamp and replay-ID verification (`NO_TIMESTAMP_REPLAY_TTL_MS = 24h`). JSON payloads are validated against the webhook's JSON Schema (Ajv) with forbidden-key rejection (`__proto__`, `constructor`, `prototype`), recursion depth cap (`MAX_PAYLOAD_DATA_DEPTH`), and regex safety checks. |
| **Repudiation** | Disputed trigger source or unauthorized caller claiming execution identity. | Every accepted delivery records a `deliveryId` and flow run audit entry. Execution runs strictly under the configured flow owner or explicitly authorized service account (`runAs`), never under arbitrary caller-supplied headers or tokens. |
| **Information Disclosure** | Signing secret leaked in API reads, lists, logs, or error bodies; endpoint token brute-forced. | Plaintext secret (`whsec_*`) is returned once on create/rotate and omitted from `get`/`list`/audit views. Logs mask `whsec_*` (`apps/api/src/logs.ts`). Unknown tokens return uniform `404` without distinguishing disabled vs non-existent endpoints. |
| **Denial of Service** | Memory exhaustion via multi-gigabyte POST body or request flood. | Streaming body-size enforcement aborts the stream before unbounded buffering (`DEFAULT_WEBHOOK_MAX_BODY_BYTES = 256 KiB`, capped at `MAX_WEBHOOK_BODY_BYTES = 1 MiB`, HTTP `413`). Bounded-LRU per-webhook and per-IP rate limiters (`DEFAULT_WEBHOOK_RATE_LIMIT_PER_MINUTE = 60`, `DEFAULT_WEBHOOK_IP_RATE_LIMIT_PER_MINUTE = 120`, HTTP `429` with `Retry-After`). |
| **Elevation of Privilege** | Triggering flows when organization or department disabled incoming webhooks. | Organization and per-department policy (`automation.incomingWebhooks.enabled`) is checked on every invocation (`403`), and flow runs remain bounded by the configured owner/service account's permissions. |

---

### 2.2 Entry Point 2 — Public Forms (BP56)

**Surface:** `GET /workspace-api/forms/public/:token`, `POST /workspace-api/forms/public/:token/challenge`, `POST /workspace-api/forms/public/:token/responses`, `POST /workspace-api/forms/:formId/uploads` (`modules/forms/server/routes.ts`, `modules/forms/server/service.ts`, `modules/forms/server/challenge.ts`).

| STRIDE | Threat | Verified Control & Code Path |
| --- | --- | --- |
| **Spoofing** | Automated bot spam submissions on unauthenticated public forms; spoofing another user on authenticated uploads. | Built-in zero-external-dependency local abuse challenge (`POST /challenge` issues a local two-number addition arithmetic challenge whose answer is SHA-256 hashed inside an HMAC-SHA256-signed, single-use, time-bounded token bound to form ID, hashed client IP, and expiry in `modules/forms/server/challenge.ts`). File uploads (`file_upload`) and `limitOneResponse` require mandatory workspace authentication (`401` when unauthenticated). |
| **Tampering** | Submitting answers to hidden/internal smart-table fields, forging quiz grades, or sending oversized payloads. | Server validates submitted answers strictly against declared form questions, strips unknown fields, computes quiz scores server-side, and locks graded/submitted records. Fastify enforces explicit route `bodyLimit` (`256 KiB` on `/responses`, `16 KiB` on `/challenge`). |
| **Repudiation** | Duplicate anonymous submissions bypassing `limitOneResponse` or de-anonymizing internal anonymous respondents. | Anonymous internal forms compute a server-keyed HMAC-SHA256 dedup key (`forms` repository) preventing duplicate submissions while never writing `respondentUserId`, name, or email into the response or underlying smart table. |
| **Information Disclosure** | Public form response leaking internal smart-table rows, respondent lists, sensitivity-labeled data, or raw server/DB error strings. | `GET /public/:token` returns only sanitized public form metadata/questions (never smart-table records or other respondents' data). BP30 sensitivity labels block public sharing when restricted. **Hardened in S.3:** `sendError` in `modules/forms/server/routes.ts` now sanitizes unexpected non-`WorkspaceError` and `internal` errors to generic `500 { code: "internal", message: "An internal error occurred." }` with `Cache-Control: no-store` while logging full details server-side. |
| **Denial of Service** | Unauthenticated GET/challenge flood or token-enumeration DB exhaustion; rapid response flooding. | **Hardened in S.3:** Added two-tier bounded-LRU pre-lookup per-IP rate limiting (`publicLookupRateLimiter` ceiling of `1,000 req/min/IP` matching the max configurable `forms.public.rateLimitPerIpPerMinute`, plus `publicMissRateLimiter` capping invalid/unavailable-token misses at `120 misses/min/IP` before `getFormByPublicToken`) in `modules/forms/server/service.ts` + `challenge.ts`, checked on `GET`, `/challenge`, and `/responses` and respecting `WORKSPACE_TRUSTED_PROXIES` so untrusted peers cannot spoof `X-Forwarded-For`, complementing per-form/per-IP submission rate limiting (`429` + `Retry-After`). |
| **Elevation of Privilege** | Public respondent reading or mutating the bound smart table directly. | Respondent table isolation enforces that public/respondent access grants zero direct read/write permissions on the underlying smart table (`apps/api/src/forms.test.ts`). |

---

### 2.3 Entry Point 3 — Outside MCP Servers & Outside A2A Agents (ADR 0055)

**Surface:** Outside connector registry, OAuth/API-key connection storage, MCP Streamable HTTP client, A2A JSON-RPC client & Agent Card discovery (`modules/automation/server/connectors.ts`, `connections.ts`, `mcp-client.ts`, `a2a.ts`, `agent-card.ts`, `outside.ts`, `platform/server-core/src/subscriptions/webhooks.ts`).

| STRIDE | Threat | Verified Control & Code Path |
| --- | --- | --- |
| **Spoofing** | Rogue external server impersonating an approved connector or redirecting to an internal metadata endpoint. | Administrators must explicitly approve connectors by audience before members connect ([decision 0055](../decisions/0055-connections-to-outside-services.md)). `sendPublic` (`platform/server-core/src/subscriptions/webhooks.ts`) enforces `https:` only, does **not** follow redirects (`3xx` responses are returned directly without following redirects), disables connection pooling (`agent: false`), and pins resolved public IPs via `guardedLookup`. |
| **Tampering** | Malicious external MCP tool schema or A2A Agent Card injecting oversized responses or deceptive read-only claims. | Outside tools default to `effect: "write"` (requiring confirmation/policy check) unless explicitly verified safe ([decision 0055](../decisions/0055-connections-to-outside-services.md)). Agent Card fetching (`modules/automation/server/agent-card.ts`) enforces `https:`, private-IP blocking (`agentCardRules`), strict content-type/size limits, and schema validation. |
| **Repudiation** | Unattributed external calls made by an agent or flow. | Outside MCP and A2A calls execute through the caller's personal or organization connection under audited task/capability contexts, recording the connector ID, tool/operation, and acting user/agent. |
| **Information Disclosure** | SSRF probing loopback (`127.0.0.1`, `::1`), cloud metadata (`169.254.169.254`), RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), IPv6-mapped IPv4 (`::ffff:127.0.0.1`), or DNS-rebinding targets; leaking OAuth client secrets or API keys. | `checkAddress` and `guardedLookup` (`platform/server-core/src/subscriptions/webhooks.ts`) reject loopback, link-local, RFC 1918, CGNAT (`100.64.0.0/10`), ULA (`fc00::/7`), and IPv4-mapped IPv6 private ranges at both URL validation and live socket DNS resolution time. Connector/connection OAuth client secrets and API keys are sealed via AES-256-GCM and never returned by `get`/`list`/audit endpoints. |
| **Denial of Service** | Slowloris or multi-megabyte streaming response from an external MCP/A2A endpoint tying up worker threads. | Outbound requests apply strict connect/response timeouts and bounded response byte ceilings (`sendPublic`, `mcp-client.ts`, `a2a.ts`). |
| **Elevation of Privilege** | Outside agent executing workspace capabilities beyond its person's mention grant or leaking cross-org data. | Mention tasks run with scoped, revocable per-task credentials (`modules/identity/server/chat-platform-grants.ts`, [decision 0070](../decisions/0070-outside-agents-and-tools-in-places.md)) and pass the single `AUTHORIZATION` service on every call. |

---

### 2.4 Entry Point 4 — Outside Chat Platforms (All 7 Connectors)

**Surface:** `GET` & `POST /workspace-api/chat-platforms/:platform/:installation/events` (`modules/identity/server/chat-platform-receiver.ts`, `chat-platform-sender.ts`, `platform/server-core/src/kept-connections.ts`), plus all 7 connectors:
- **Slack:** `connectors/slack/{signature,receive,requests,server}.ts`
- **Feishu / Lark:** `connectors/feishu/{signature,encryption,receive,hosts,requests,server}.ts`
- **DingTalk:** `connectors/dingtalk/{signature,receive,requests,server}.ts`
- **WeCom (Enterprise WeChat):** `connectors/wecom/src/{crypto,xml,receive,requests,server}.ts`
- **Discord (Gateway + REST):** `connectors/discord/{gateway,api,receive,requests,server}.ts`
- **Microsoft Teams (Bot Framework):** `connectors/teams/{keys,token,receive,hosts,requests,server}.ts`
- **Google Chat:** `connectors/google-chat/{keys,token,receive,hosts,requests,server}.ts`
- **Incoming Webhooks (outbound bridge):** `connectors/chat-webhooks/{address,webhooks}.ts`

| STRIDE | Threat | Verified Control & Code Path |
| --- | --- | --- |
| **Spoofing** | Unsigned or replayed webhook event injected into `/workspace-api/chat-platforms/:platform/:installation/events`. | Every push-mode platform verifies cryptographic authenticity against exact raw bytes before parsing business fields: Slack HMAC-SHA256 (`v0`, ±5 min timestamp), Feishu SHA-256 signature + optional AES-256-CBC decryption, DingTalk HMAC-SHA256 timestamp signature (±1h window) + group membership verification before handover, WeCom SHA-1 sorted signature + AES-256-CBC PKCS#7 decryption with CorpID check, Teams Bot Framework RS256 JWT verified against Microsoft JWKS/OpenID metadata + audience/issuer check, Google Chat RS256 Bearer JWT verified against Google JWKS/audience. Discord operates exclusively over outbound `wss:` Gateway (`allowedSocketAddress` in `platform/server-core/src/kept-connections.ts`) and returns `404` on the HTTP event receiver. |
| **Tampering** | XXE / DTD entity expansion in WeCom XML payloads; host substitution in Teams `serviceUrl` or Feishu/Google Chat outbound calls. | WeCom XML parser (`connectors/wecom/src/xml.ts`) uses strict tag extraction with zero external entity expansion. Teams (`connectors/teams/hosts.ts`), Feishu (`connectors/feishu/hosts.ts`), Google Chat (`connectors/google-chat/hosts.ts`), and `chat-webhooks` (`connectors/chat-webhooks/address.ts`) pin outbound requests to allowlisted official HTTPS hosts with SSRF private-IP checks. |
| **Repudiation** | Unverified external speaker impersonating an organization member. | External chat authors have no implicit workspace account ([decision 0071](../decisions/0071-chat-bridges.md)); acting on behalf of a workspace member requires an explicit linked identity and active organization membership check. |
| **Information Disclosure** | Bot tokens, signing secrets, AES keys, or OAuth client secrets exposed via API/logs; encrypted workspace chats bridged externally. | Installation credentials are sealed via `SECRETS` and redacted from admin views and structured logs. Encrypted workspace conversations are never forwarded to outside chat platforms ([decision 0071](../decisions/0071-chat-bridges.md)). |
| **Denial of Service** | Oversized event payload or unroutable HTTP method flood on event receiver. | `chat-platform-receiver.ts` caps raw body size at `1 MiB` (`413` on overflow), rejects unsupported `GET` challenges with `405`, and fails closed (`404`) for unknown platforms, kept-connection platforms (`discord`), or missing installations. Edge reverse-proxy rate limiting is recommended for `/workspace-api/chat-platforms/*` on internet-facing deployments (Section 6). |
| **Elevation of Privilege** | Outbound Discord Gateway redirect hijacking worker socket to internal service. | `allowedSocketAddress` (`platform/server-core/src/kept-connections.ts`) enforces `wss:` protocol, allowlisted Discord hostnames (`*.discord.gg`), and rejects private/loopback IPs before opening WebSockets. |

---

### 2.5 Entry Point 5 — Sites (Agent- & User-Authored HTML Isolation)

**Surface:** Dedicated Sites origin (`WORKSPACE_SITES_ORIGIN`), `GET /t/*`, `GET /p/*`, `GET /s/*`, `GET /public/s/*`, `GET /__site_bridge.js`, `POST /workspace-api/sites/frame`, `POST /workspace-api/sites/frame-info`, `POST /workspace-api/sites/frame-data`, `POST /workspace-api/sites/public-frame`, `POST /workspace-api/sites/public-frame-info` (`modules/sites/server/origin.ts`, `bridge.ts`, `tickets.ts`, `apps/api/src/server.ts`).

| STRIDE | Threat | Verified Control & Code Path |
| --- | --- | --- |
| **Spoofing** | Forged or replayed Sites frame ticket accessing another release, draft, or workspace. | Frame tickets are HMAC-SHA256 signed with a purpose-separated key derived from `SECRETS` (`modules/sites/server/tickets.ts`), carrying short TTL (`FRAME_TTL_MS`), site/version/release/draft binding, and public flag (`p`). |
| **Tampering** | Malicious HTML/JS inside a Site escaping the sandbox, calling workspace APIs, navigating top frame, or submitting forms to exfiltrate data. | Sites pages (`GET /t/*` and `GET /p/*`) are served exclusively from a **separate hostname** (`WORKSPACE_SITES_ORIGIN` — verified distinct from `WORKSPACE_URL` in `apps/api/src/server.ts`) with zero workspace cookies and strict response headers (`modules/sites/server/origin.ts`): `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src <origin> 'unsafe-inline'; style-src <origin> 'unsafe-inline'; img-src <origin> data:; font-src <origin>; media-src <origin>; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors <workspace-origin>`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and `X-Robots-Tag: noindex, nofollow` when search indexing is disabled. |
| **Repudiation** | Unaudited publishing or modification of public Sites releases. | Draft creation, release publishing, and public-link toggling are audited capabilities governed by `AUTHORIZATION` and workspace policies. |
| **Information Disclosure** | Public frame ticket used against authenticated sheet-binding data endpoints; XSS on Sites error pages. | **Hardened in S.3:** `POST /workspace-api/sites/frame-data` now explicitly rejects public tickets (`!ticket.p`) in addition to workspace/session verification. Error HTML pages returned by `refuse()` now emit strict `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'` alongside `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`. |
| **Denial of Service** | Unauthenticated POST floods inflating `recordPageView` DB writes or exhausting ticket validation, or large request bodies sent to public-frame endpoints. | **Hardened in S.3:** Added bounded-LRU trusted-proxy-aware per-IP rate limiting (`120 req/min/IP`, `429` + `Retry-After` + `Cache-Control: no-store`) before `resolvePublicSite` / `tickets().read()` AND explicit `bodyLimit: 16 * 1024` (16 KiB) on unauthenticated `POST /workspace-api/sites/public-frame` and `POST /workspace-api/sites/public-frame-info` (`modules/sites/server/origin.ts`). Edge reverse-proxy rate limiting is also recommended for static public asset routes `GET /p/*` (Section 6). |
| **Elevation of Privilege** | Site script reading parent workspace DOM or cookies. | Separate origin + CSP `sandbox allow-scripts` (intentionally omitting `allow-same-origin`) gives every rendered Site an opaque unique origin, preventing parent DOM access, storage access, and cookie theft even if scripts execute inside the Site. |

---

### 2.6 Entry Point 6 — Voice & Live-Channel Endpoints (WebSockets & SSE)

**Surface:** Live event WebSocket (`GET /workspace-api/live`, `apps/api/src/live.ts`, `platform/server-core/src/events/live.ts`), Voice sessions & WebSocket (`POST /workspace-api/models/voice/sessions`, `GET /workspace-api/models/voice`, `modules/models/server/voice.ts`), RTC signaling & voice WebSockets (`GET /workspace-api/rtc/signaling`, `modules/rtc/server/signaling.ts`, `voice-session.ts`), Copilot run SSE (`GET /workspace-api/copilot/runs/:id/events`, `modules/copilot/server/index.ts`).

| STRIDE | Threat | Verified Control & Code Path |
| --- | --- | --- |
| **Spoofing** | Cross-Site WebSocket Hijacking (CSWSH) from an attacker's web page using the victim's session cookie; unauthenticated WS/SSE connections. | All WebSocket upgrade handlers (`apps/api/src/live.ts`, `modules/models/server/voice.ts`, `modules/rtc/server/signaling.ts`) validate `Origin` against the configured `WORKSPACE_URL` without trusting spoofed `X-Forwarded-Host`, and authenticate every upgrade via `IDENTITY` (`401` / socket close on missing or revoked credentials). Voice sessions require short-lived server-issued session tokens bound to the authenticated user/workspace. Copilot SSE (`RUN_EVENTS`) runs behind `allow("read")` and checks run ownership. |
| **Tampering** | Replaying expired voice/RTC signaling tokens or subscribing to another room's events. | Voice session tokens are single-use / short-TTL and bound to workspace + actor; RTC signaling verifies room membership and call authorization on every join and state update; Live channel re-checks resource read authorization (`access`) on every delivered outbox event ([decision 0037](../decisions/0037-live-channel.md)). |
| **Repudiation** | Unattributed call joins or live mutations. | Voice session creation, RTC room joins, and Copilot run starts are logged and audited under the verified `actor.id` and `requestId`. |
| **Information Disclosure** | Unauthorized user reading another user's Copilot SSE stream, or raw internal exception details leaking from SSE error handling. | `runs.follow` verifies `own(run, context)` before streaming any event. **Hardened in S.3:** `modules/copilot/server/index.ts` `RUN_EVENTS` SSE handler now propagates unexpected non-`WorkspaceError` / `internal` errors to Fastify's sanitized error handler instead of echoing raw `error.message`, and sets `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on hijacked SSE responses. |
| **Denial of Service** | Unbounded WebSocket connection floods, oversized frames, or slow-consumer memory growth. | Live channel enforces per-user and global connection ceilings, bounded replay window (`1,000` events before reset), heartbeat pings, and max WebSocket payload caps (`apps/api/src/live.ts`, `platform/server-core/src/events/live.ts`). Voice and RTC WebSockets enforce frame size limits and session duration caps. |
| **Elevation of Privilege** | Suspended/removed member keeping an open WebSocket or SSE stream alive. | Session revocation and org sign-out immediately close active live WebSockets and terminate running Copilot sessions (`modules/identity/server/session-control.ts`, `apps/api/src/live.ts`). |

---

## 3. Cross-Cutting Security Controls

| Control | Verified Implementation |
| --- | --- |
| **Authentication on every route & tool** | All protected HTTP routes enforce `allow("read" \| "write")` or `signedIn()`; all MCP tools route through `protocols/mcp/src/mcp.ts` -> `IDENTITY` -> `CapabilityRegistry.execute`, enforcing scopes, membership, module enablement, and resource authorization (`apps/api/src/internet-trial-security.test.ts`, `apps/api/src/security-asvs.test.ts`). |
| **Rate & body-size limits on unauthenticated routes** | Incoming webhooks: streaming `256 KiB` default / `1 MiB` max (`413`) + per-webhook & per-IP rate limits (`429`). Public forms: two-tier pre-lookup per-IP rate limits (`1,000 req/min/IP` ceiling aligned with `forms.public.rateLimitPerIpPerMinute` max + `120 invalid-token misses/min/IP`, `429`), per-form/IP submission rate limit (`429`), local arithmetic challenge, `256 KiB` response / `16 KiB` challenge body limits (`413`). Sites public-frame endpoints: per-IP rate limit (`120 req/min/IP`, `429` + `Retry-After`) + `16 KiB` body limit (`413`). Chat platform events: `1 MiB` body limit (`413`). Credential endpoints: per-account & per-IP exponential lockout (`modules/identity/server/attempts.ts`). Edge reverse-proxy rate limiting is recommended for static `/p/*` and `/workspace-api/chat-platforms/*`. |
| **SSRF private-IP / IPv6-mapped / DNS-rebinding defense** | `checkAddress` and `guardedLookup` (`platform/server-core/src/subscriptions/webhooks.ts`) enforce public `https:` only and reject loopback (`127.0.0.0/8`, `::1`), RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64/10`), ULA (`fc00::/7`), and IPv4-mapped IPv6 (`::ffff:127.0.0.1`, `::ffff:169.254.169.254`, `::ffff:10.0.0.1`) at both URL check time and live DNS lookup time; `sendPublic` does not follow redirects (`3xx` responses are returned directly) and uses unpooled sockets (`agent: false`). `allowedSocketAddress` (`platform/server-core/src/kept-connections.ts`) applies equivalent protection to outbound `wss:` sockets. |
| **Secret hygiene** | Secrets are sealed with AES-256-GCM (`platform/server-core/src/config/sealer.ts`). Incoming webhook signing secrets, outside connector/connection OAuth client secrets & API keys, model provider API keys, and chat-platform credentials are never returned by `get`/`list` capabilities, audit logs, or Takeout exports. Structured logs (`apps/api/src/logs.ts`) strip `req`/`res`/`headers` and redact secret keys, `Bearer`/`Basic` headers, URL credentials, `owj_*`, `owe_*`, `whsec_*`, and session cookies. |
| **Prompt-injection defense (Part N.5)** | `scanPromptInjection` (`platform/server-core/src/prompt-injection.ts`) scans untrusted content (external mail, shared documents, external chat messages) for hidden HTML/CSS (`display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`, white-on-white), Unicode bidi overrides (`U+202A–U+202E`, `U+2066–U+2069`) and zero-width obfuscation (`U+200B–U+200D`, `U+FEFF`), instruction overrides, system-prompt spoofing, and assistant exfiltration directives. `PENDING_CHANGES_PORT` (`modules/copilot/server/pending-changes.ts`) and `modules/copilot/server/secretary.ts` check sources before reasoning or proposing: matched sources are flagged (`copilot.injection.flag` audit event), redacted (stripping emails/secrets from `excerptRedacted`), blocked from acting/proposing, and clearable only by a human organization administrator (never by a non-admin member or an agent). Clean outside content is additionally capped at priority `<= P2`, marked `suggestedByContent`, requires full detail review, and enforces AP3 confirmation floors. |

---

## 4. Dependency & License Audit Results

Executed against the production and full dependency trees (`pnpm-lock.yaml`):

| Check | Before S.3 Remediation | After S.3 Remediation |
| --- | --- | --- |
| `pnpm audit --prod` | 4 vulnerabilities: 1 critical (`GHSA-ghv9-86vm-4v8m`), 2 high (`GHSA-m6qr-m48x-3xhh`, `GHSA-w3gc-668g-rf8f` via `@modelcontextprotocol/sdk > cross-spawn <7.1.1`), 1 low (`minimatch <=11.0.9` via `@fastify/static > glob`) | **0 vulnerabilities (`No known vulnerabilities found`)** |
| `pnpm audit` (all deps) | 8 vulnerabilities: 1 critical, 5 high (above + `js-yaml <4.3.2` and `brace-expansion <2.1.7` via dev tool `openapi-typescript`), 1 moderate, 1 low | **0 vulnerabilities (`No known vulnerabilities found`)** |
| `node scripts/licenses.mjs` | Passed | **Passed (`Every installed package's license is allowed.`)** |
| Univer exact-version pin (`1.6.0`) | Intact | **Intact (zero Univer packages modified)** |

Remediation was applied via same-major `overrides` in `pnpm-workspace.yaml` (`cross-spawn@^7.1.1`, `minimatch@^11.0.10`, `js-yaml@^4.3.2`, `brace-expansion@^2.1.7`).

---

## 5. Findings Discovered & Remediated During S.3 Review

| ID | Severity | Component | Finding | Fix & Regression Test |
| --- | --- | --- | --- | --- |
| **S3-01** | **Critical / High** | `pnpm-workspace.yaml`, `pnpm-lock.yaml` | Production transitive dependency `cross-spawn <7.1.1` (pulled by `@modelcontextprotocol/sdk`) carried 1 critical and 2 high advisories; `minimatch`, `js-yaml`, and `brace-expansion` carried 5 additional advisories. | Pinned same-major patched ranges in `pnpm-workspace.yaml` without altering Univer pins; verified `pnpm audit --prod` = 0, `pnpm audit` = 0, and `node scripts/licenses.mjs` passes. |
| **S3-02** | **High** | `modules/forms/server/routes.ts` | `sendError()` returned raw `error.message` on HTTP 500 for unexpected non-`WorkspaceError` and `WorkspaceError("internal")` failures on unauthenticated public form routes (violating ASVS V7.4.1 error sanitization). | Sanitized unexpected and `internal` errors to generic `500 { code: "internal", message: "An internal error occurred." }` with `Cache-Control: no-store` while logging diagnostics via `request.log.error`. Covered in `apps/api/src/internet-trial-security.test.ts`. |
| **S3-03** | **High** | `modules/forms/server/service.ts`, `challenge.ts` | Unauthenticated `GET /workspace-api/forms/public/:token`, `/challenge`, and `/responses` performed database lookups (`getFormByPublicToken`) before any rate limit executed, allowing unauthenticated DB query floods and token enumeration. | Added two-tier bounded-LRU pre-lookup per-IP rate limiting (`1,000 req/min/IP` ceiling aligned with `forms.public.rateLimitPerIpPerMinute` max + `120 invalid-token misses/min/IP`) checked before database lookup in `getPublicForm`, `issuePublicChallenge`, and `submitPublicResponse`, returning `429` with `Retry-After`. Covered in `apps/api/src/internet-trial-security.test.ts` (including untrusted-proxy `X-Forwarded-For` spoofing refusal). |
| **S3-04** | **Medium** | `modules/sites/server/origin.ts` | Authenticated `POST /workspace-api/sites/frame-data` did not explicitly reject public (`ticket.p`) tickets; unauthenticated `/sites/public-frame` and `/public-frame-info` lacked per-IP rate limiting and inherited the 1 MiB default body limit; Sites `refuse()` HTML error pages omitted a `Content-Security-Policy` header. | Added `!ticket.p` rejection on `/sites/frame-data`, bounded-LRU trusted-proxy-aware per-IP rate limiting (`120 req/min/IP`, `429` + `Retry-After`) + `bodyLimit: 16 * 1024` on `/public-frame` and `/public-frame-info`, and strict `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'` on `refuse()`. Covered in `apps/api/src/internet-trial-security.test.ts`. |
| **S3-05** | **Medium** | `modules/copilot/server/index.ts` | Copilot SSE route (`GET /workspace-api/copilot/runs/:id/events`) caught all errors and echoed raw `error.message` with HTTP 404, and hijacked SSE `writeHead` omitted `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. | Propagated unexpected and `internal` errors to Fastify's sanitized error handler (`isWorkspaceError` check) and added `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` to SSE headers. Covered in `apps/api/src/internet-trial-security.test.ts`. |

---

## 6. Operator Pre-Trial Checklist Before Public-Internet Exposure

Before pointing a public DNS name at a trial server, operators should confirm every item below (see [administrator.md](../guides/administrator.md) and [operations.md](../guides/operations.md)):

1. **TLS & Origin Isolation:** Serve over HTTPS with `WORKSPACE_URL=https://<domain>` and configure a **separate hostname** for `WORKSPACE_SITES_ORIGIN=https://<sites-domain>` when Sites is enabled.
2. **Trusted Proxy Configuration & Edge Rate Limiting:** Set `WORKSPACE_TRUSTED_PROXIES` strictly to the reverse proxy's IP/CIDR so client IP rate limiting (`X-Forwarded-For`) and HTTPS enforcement cannot be spoofed by internet callers. Configure edge rate limiting at your reverse proxy for high-volume static/webhook routes (`GET /p/*` on the Sites origin and `/workspace-api/chat-platforms/*`) as defense-in-depth alongside the in-application limiters.
3. **Internal-Only Metrics:** Bind `WORKSPACE_METRICS` exclusively to loopback (`127.0.0.1:9464`) with a high-entropy `WORKSPACE_METRICS_TOKEN`; never reverse-proxy `/metrics`.
4. **Secrets & Backups:** Set a dedicated root-only `WORKSPACE_SECRET_KEY`, configure an off-host `WORKSPACE_JOURNAL`, and run at least one encrypted backup + verify drill before inviting external trial users.
5. **External Surface Least Privilege:** Keep `automation.incomingWebhooks.enabled`, public Forms, and outside MCP/A2A connectors disabled until needed, and review flagged prompt-injection events regularly via `copilot.injection.list`.
6. **External Security Review:** Before general public launch beyond controlled trials, schedule an independent third-party penetration test covering the six surfaces above alongside the [OWASP ASVS Level 2 Self-Review](asvs-l2-review.md).
