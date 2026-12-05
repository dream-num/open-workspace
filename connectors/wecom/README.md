# WeCom

WeCom (Enterprise WeChat) delivers signed and AES-256-CBC encrypted callback events to a workspace HTTPS endpoint. Callback URL setup uses a signed `GET` request with an encrypted `echostr`, and messages arrive as signed `POST` XML envelopes carrying an encrypted message payload. Replies go back through WeCom's `cgi-bin/message/send` (for direct and private messages) and `cgi-bin/appchat/send` (for group chats) using a cached `access_token`.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work package | AP11 in the [roadmap](../../docs/roadmap.md#agent-permissions) |
| Requirements | AGP-089 to AGP-091, with AGP-060 for the speaker |
| Read first | [Decision 0070](../../docs/decisions/0070-outside-agents-and-tools-in-places.md), [Feishu's connector](../feishu/README.md) and [DingTalk's connector](../dingtalk/README.md), which this one follows |
| Depends on | `platform/core` for the interface and `platform/server-core` for the registry and the contract tests |
| Today | The connector registers the platform `wecom` with the server and adds its administrator runbook `skills/admin-wecom`. Identity verifies `GET` `echostr` callback setup and `POST` encrypted XML deliveries through it, decrypts with 32-byte PKCS#7 unpadding and strict CorpID verification, deduplicates deliveries by `MsgId`, exchanges `corpId` and `secret` for a cached `access_token`, identifies the app via `cgi-bin/agent/get`, and sends replies via `cgi-bin/message/send` and `cgi-bin/appchat/send`. Everything is exercised against signed and encrypted fixtures and a local stand-in WeCom HTTP server on SQLite and PostgreSQL; a run against a live WeCom tenant awaits the owner's acceptance. |

## Owns

- WeCom's SHA-1 callback signature (`msg_signature` over sorted `[token, timestamp, nonce, encrypt]`) with constant-time comparison and a 5-minute replay window
- AES-256-CBC decryption with 32-byte block PKCS#7 padding validation and strict constant-time `receiveId` (CorpID) verification, using `node:crypto` only
- Zero-dependency XML parsing for outer encrypted envelopes, self-built app messages, and group robot callbacks (with XXE/DOCTYPE and duplicate `<Encrypt>` refusal)
- Outbound requests for `cgi-bin/gettoken`, `cgi-bin/agent/get`, `cgi-bin/message/send`, and `cgi-bin/appchat/send`, plus WeCom error-code mapping
- The five declared credentials (`corpId`, `agentId`, `secret`, `token`, `encodingAesKey`) and the console setup configuration

## Offers to others

`wecomConnector(botUserId?)` implements the [chat platform interface](../../platform/core/src/chat-platform.ts), with `open`, `authorize`, `authorized`, `bearerQueryParam: "access_token"`, and `challengeFormat: "text"`, and declares its five credentials. Without `botUserId` it writes the configuration and answers `GET` callback URL verification.

| Supports | In this step |
| --- | --- |
| Bot identification | `identify` is true. `cgi-bin/agent/get` confirms `agentId` for the configured `corpId` and `secret`. |
| Replies visible to one speaker | `privateReplies` is true. Sent through `cgi-bin/message/send` to `touser` as the self-built app. |
| Direct messages | `directMessages` is true. Direct text messages to the app need no mention and are answered via `cgi-bin/message/send`. |
| Showing task states | `states` is true. Each state is sent as a plain text message. |
| Threads, editing an answer | No. WeCom plain text messages do not thread replies and cannot be edited in place, so `threads` and `editAnswer` are false. |
| Links in an answer | No. Plain text messages do not have a separate literal link structure without mixing HTML markup into the body, so `links` is false. |
| Files | WeCom files require a separate media upload (`cgi-bin/media/upload`). Not built yet, so `files` is false. |

## Setting it up

An administrator creates a `wecom` installation with an app name alone. The workspace answers with the [configuration](src/manifest.ts) to enter in WeCom's admin console (`https://work.weixin.qq.com/wework_admin/frame#apps`). WeCom issues five values, kept under these declared ids:

| Credential | In the console | Secret | Used for |
| --- | --- | --- | --- |
| `corpId` | CorpID (My Company) | no | Installation id, `gettoken`, and strict AES `receiveId` verification |
| `agentId` | AgentId | no | App identification (`agent/get`) and `message/send` |
| `secret` | Secret | yes | Exchanging for `access_token` (`gettoken`) |
| `token` | Token (Receive Messages API) | yes | Verifying SHA-1 `msg_signature` on `GET` and `POST` callbacks |
| `encodingAesKey` | EncodingAESKey (Receive Messages API) | yes | AES-256-CBC decryption of `echostr` and `<Encrypt>` |

`corpId` is entered once, as the credential `corpId` (`installationFrom: "corpId"`). Once `corpId`, `token`, and `encodingAesKey` are saved, the callback address appears and answers WeCom's `GET` URL verification challenge with plain-text decrypted `echostr`. Entering `agentId` and `secret` exchanges for `access_token`, verifies the app via `cgi-bin/agent/get`, and activates the installation.

An administrator's agent follows the runbook [`admin-wecom`](skills/admin-wecom/SKILL.md), registered via server skills on startup.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| AP11.1 | Platform interface extensions (`PlatformDelivery.query`/`method`, `bearerQueryParam`, `challengeFormat`), WeCom crypto/XML/requests/manifest, and contract + unit tests | done against signed and encrypted fixtures |
| AP11.2 | Server module registration, Admin EN + zh-CN labels, administrator runbook, and `AGP-AT-09` API integration test against a local stand-in WeCom HTTP server on SQLite and PostgreSQL | done on SQLite and PostgreSQL |
| AP11.3 | Verification against a live WeCom tenant and settling items under [Open](DESIGN.md#open) | awaits the owner's acceptance |

## Rules here

- Verify `msg_signature` and the 5-minute timestamp window before decrypting anything.
- Always decrypt with 32-byte block PKCS#7 unpadding and verify `receiveId === corpId` in constant time; never accept a payload whose `receiveId` or inner `<ToUserName>` differs from the installation's `corpId`.
- Reject XML containing `<!DOCTYPE`, `<!ENTITY`, trailing garbage, or duplicate `<Encrypt>` tags.
- `corpId` and `UserId` select a workspace link created at sign-in (AGP-060); nothing else WeCom says about a speaker is trusted.
- Never log, return, or embed `secret`, `token`, `encodingAesKey`, or `access_token` in responses, audit records, or events.
