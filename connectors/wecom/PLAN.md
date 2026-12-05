# WeCom connector implementation plan

## AP11

Brings WeCom (Enterprise WeChat) behind AP8's chat-platform interface (AGP-089 to AGP-091, AGP-AT-09).

- [x] Extend `PlatformDelivery` with optional `query` and `method`, `ChatPlatformConnector` with optional `bearerQueryParam` and `challengeFormat`, `chat-platform-receiver` with signed `GET` callback URL verification and plain-text challenge output, `chat-platform-sender` with query-parameter bearer attachment, and the shared contract test kit.
- [x] Implement WeCom SHA-1 `msg_signature` verification (constant-time `timingSafeEqual`, 5-minute replay window), AES-256-CBC decryption with 32-byte PKCS#7 padding validation and strict constant-time CorpID (`receiveId`) verification in `src/crypto.ts` using `node:crypto` only.
- [x] Implement zero-dependency XML parsing in `src/xml.ts` and inbound event handling in `src/receive.ts` for `GET` `echostr` verification, direct self-built app messages, group chat messages, and group robot callbacks.
- [x] Implement outbound WeCom request builders (`cgi-bin/gettoken`, `cgi-bin/agent/get`, `cgi-bin/message/send`, `cgi-bin/appchat/send`), error-code mapping, and setup manifest (`src/requests.ts`, `src/manifest.ts`).
- [x] Run AP8's shared `chatPlatformContract` test kit plus unit tests for crypto, 32-byte PKCS#7 padding, XML security, and request builders in `src/index.test.ts`.
- [x] Register `@open-workspace/connector-wecom` in `apps/api`, add EN + zh-CN Admin and server messages in `modules/identity`, and add the administrator setup skill `skills/admin-wecom/SKILL.md`.
- [x] Add `apps/api/src/chat-platform-wecom.test.ts` verifying `AGP-AT-09` against signed+encrypted fixtures and a local stand-in WeCom HTTP server over HTTP and MCP on both SQLite and PostgreSQL.
- [ ] Run against a live WeCom tenant and confirm items under [Open](DESIGN.md#open) (owner acceptance).
