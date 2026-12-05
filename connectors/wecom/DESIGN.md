# WeCom connector design

## Shape

The [package entry](src/index.ts) builds a synchronous `ChatPlatformConnector` for `"wecom"`. Following [Feishu](../feishu/DESIGN.md) and [DingTalk](../dingtalk/DESIGN.md), the connector performs pure cryptographic verification, decryption, XML reading, and request building, while `modules/identity` owns secret storage, `access_token` caching, durable delivery claims, and network I/O. The [server entry](src/server.ts) registers the platform and its setup skill.

WeCom required three small, general additions to the [chat platform interface](../../platform/core/src/chat-platform.ts) and identity's receiver/sender:

| WeCom protocol detail | Interface addition |
| --- | --- |
| Callback signature (`msg_signature`, `timestamp`, `nonce`) and URL verification (`echostr`) arrive in URL query parameters on `GET` and `POST` | `PlatformDelivery.query` and `PlatformDelivery.method`, `challengeMethod?: "GET" \| "POST"` on `ChatPlatformConnector`, and a `GET` route on `serveChatPlatformEvents` restricted up front to connectors declaring `challengeMethod: "GET"` and rejecting non-challenge reads with `405` before any state mutation. |
| Callback URL verification expects the decrypted `echostr` as `text/plain` rather than JSON `{"challenge": ...}` | `challengeFormat?: "json" \| "text"` on `ChatPlatformConnector`. |
| Outbound APIs authenticate via `?access_token=...` instead of `Authorization` or a custom header | `bearerQueryParam?: string` on `ChatPlatformConnector`, appended by `chatPlatformSender` after checking `origins`. |

## Sources

Implemented from WeCom's published server developer documentation:

| Page | Used for |
| --- | --- |
| [Callback configuration & verification](https://developer.work.weixin.qq.com/document/path/90930) | `GET` `msg_signature`, `timestamp`, `nonce`, `echostr` verification and plain-text response |
| [Callback encryption & decryption](https://developer.work.weixin.qq.com/document/path/90968) | SHA-1 over sorted `[token, timestamp, nonce, encrypt]`, AES-256-CBC with `EncodingAESKey + "="`, IV = first 16 bytes of AES key, 32-byte PKCS#7 padding, `random(16) \|\| msg_len(4 BE) \|\| msg \|\| receiveId` |
| [Receive messages](https://developer.work.weixin.qq.com/document/path/90239) | Standard app XML (`ToUserName`, `FromUserName`, `CreateTime`, `MsgType`, `Content`, `MsgId`, `AgentID`) |
| [Get access_token](https://developer.work.weixin.qq.com/document/path/91039) | `GET /cgi-bin/gettoken?corpid=...&corpsecret=...`, 7200-second expiry |
| [Get app details](https://developer.work.weixin.qq.com/document/path/90227) | `GET /cgi-bin/agent/get?agentid=...` to confirm `agentId` |
| [Send app message](https://developer.work.weixin.qq.com/document/path/90236) | `POST /cgi-bin/message/send` (`touser`, `agentid`, `msgtype: "text"`, `invaliduser`, `msgid`) |
| [Send group chat message](https://developer.work.weixin.qq.com/document/path/90248) | `POST /cgi-bin/appchat/send` (`chatid`, `msgtype: "text"`) |
| [Global error codes](https://developer.work.weixin.qq.com/document/path/90313) | Mapping `errcode` to `PlatformFailure["failed"]` |

## Credentials

| Id | Secret | Read by |
| --- | --- | --- |
| `corpId` | no | `authorize`, `open` (`receiveId` verification); also `installationFrom` |
| `agentId` | no | `identify`, `authorize` (required before exchange), `message/send` via `botUserId` |
| `secret` | yes | `authorize` (`cgi-bin/gettoken`) only |
| `token` | yes | `verify` (SHA-1 `msg_signature`) only |
| `encodingAesKey` | yes | `open` (AES-256-CBC decryption) only |

`sendsWith` is `["corpId", "agentId", "secret"]`. Replacing `token` or `encodingAesKey` does not re-identify the app; replacing `corpId`, `agentId`, or `secret` triggers `cgi-bin/gettoken` + `cgi-bin/agent/get`.

## Cryptography and XML parsing

All cryptography uses Node's built-in `node:crypto` and `node:buffer` in [src/crypto.ts](src/crypto.ts), with zero third-party XML or crypto dependencies:

1. **Signature verification (`validWecomDelivery`)**: validates single non-empty query parameters `msg_signature`, `timestamp`, `nonce`, checks `Math.abs(now - signedAt) <= 300_000` (5 minutes), sorts `[token, timestamp, nonce, encrypt]` by ASCII/UTF-16 code point, hashes with SHA-1, and compares the 20-byte digest against the decoded 40-hex-character `msg_signature` via `crypto.timingSafeEqual`.
2. **AES-256-CBC decryption (`decryptWecom`)**: decodes the 43-character Base64 `encodingAesKey` (`+ "="`) into a 32-byte key with `iv = key.subarray(0, 16)`, disables Node's 16-byte auto-padding, validates all `1..32` bytes of WeCom's 32-byte PKCS#7 padding in a full loop, parses `random(16) || msg_len(4 BE) || msg || receiveId`, validates UTF-8, and compares `receiveId` against `corpId` using SHA-256 + `crypto.timingSafeEqual`.
3. **XML reader (`src/xml.ts`)**: refuses `<!DOCTYPE`, `<!ENTITY`, trailing garbage, malformed tags, and duplicate `<Encrypt>` tags. Supports CDATA, standard XML entities, standard self-built app XML, and 1-level nested elements (`<From><UserId>`, `<Text><Content>`) used by WeCom group robot callbacks.

Because WeCom's SHA-1 signature covers the AES-256-CBC ciphertext carrying the speaker and CorpID, `speakerSigned` is `true`.

## Reading events

- `GET` requests with valid `msg_signature` and decrypted `echostr` read as `{ kind: "challenge", challenge }`.
- `POST` text messages read as `{ kind: "mention", mention }`:
  - Direct messages (no `<ChatId>`, or `<ChatType>single</ChatType>`) set `conversation: "user:<UserId>"` and `directMessage: true`.
  - Group messages (`<ChatId>` present and `<ChatType>` not `"single"`) set `conversation: <ChatId>`.
  - `<AgentID>`, when present alongside `botUserId`, must match `botUserId`; mismatches read as `outside_installation`.
  - Non-text `<MsgType>` (such as `image` or `event`) reads as `not_a_mention`.
  - Messages from `"sys"` or `botUserId` read as `from_a_bot`.

## Outbound requests and error mapping

- `cgi-bin/gettoken` exchanges `corpId` and `secret` for `access_token` (`expires_in: 7200`), cached by `chatPlatformSender` until 60 seconds before expiry.
- `cgi-bin/agent/get?agentid=<agentId>` confirms the app and returns `botUserId = String(agentid)`.
- `cgi-bin/message/send` sends private replies and direct messages (`touser`, `agentid`, `msgtype: "text"`). If `invaliduser` is non-empty, `wecomSent` returns `{ failed: "not_in_conversation" }` so identity posts the neutral `identity.platformLink.privateRefused.wecom` notice in group chats.
- `cgi-bin/appchat/send` sends group chat messages (`chatid`, `msgtype: "text"`). Because WeCom returns `{ errcode: 0, errmsg: "ok" }` without `msgid`, `wecomSent` returns `{ message: "appchat:<chatid>" }` when given the request.
- Expired/invalid bearer codes (`40014`, `42001`) map to `unknown` so the sender drops the cached `access_token` and fetches a new one without revoking `secret`. Invalid credentials (`40001`, `40013`) map to `revoked`.

## Open

To be confirmed against a live WeCom tenant during owner acceptance:

- **Enterprise Trusted IP requirement**: WeCom requires the server's public egress IP to be listed in the self-built app's trusted IP list (`errcode: 60020` otherwise).
- **Group chat replies via `appchat/send`**: `cgi-bin/appchat/send` only sends to group chats created through the app (`cgi-bin/appchat/create`); replies in user-created group chats with a Smart Bot / Group Robot callback may require the callback's passive encrypted reply or webhook flow in a follow-up step.
- **File replies**: uploading media via `cgi-bin/media/upload` and sending `msgtype: "file"` is deferred (`supports.files: false`).
