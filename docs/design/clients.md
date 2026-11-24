# Clients: every screen, and apps of their own

Status: the form factors, the links, sign-in for apps, the live channel, push and documents in a WebView are built; the protocols native apps need beyond what exists are planned, each in the package named below. Answers MOD-01, MOD-02, ARC-04 and the client side of AG-01 and MCP-01; the decision is [0013](../decisions/0013-clients.md).

A client is anything a person uses the workspace through. Three kinds exist, and all three use the same server the same way:

| Client | Where it lives | Talks to the server through |
| --- | --- | --- |
| The page, on a desktop and on a phone | This repository: `apps/web` and the client packages | The HTTP API, the collaboration endpoint, the links |
| iOS and Android apps | Repositories of their own | The same, plus sign-in for apps, push and a live channel |
| Programs: assistants, scripts, flows | Anywhere | MCP and the HTTP API ([guides/mcp.md](../guides/mcp.md)) |

No client gets a way in the others do not have. A native app is one more caller of the published protocols, not a second backend.

## 1. Form factors in the page

The page has two arrangements, desktop and mobile ([formFactor.ts](../../platform/client-core/src/formFactor.ts)). The form factor follows the screen: a phone held either way gets the mobile one, a tablet the desktop one, as Google's do. A person may fix it from the account menu ("Desktop version", "Mobile version"), and the choice is kept in the browser.

The rule is Univer's: a product registers its desktop interface or its mobile one, and each feature its desktop or its mobile part, under the same name. The workspace applies it at every level:

| Level | Registers for phones | Without it |
| --- | --- | --- |
| An app | `mobile.Page` in its manifest | The desktop page |
| A kind of file | `mobile.editor` or `mobile.View` | The desktop editor, told the form factor in `mount` |
| An editor | `phone: true`: it draws its own controls on a phone | The editor shell keeps its desktop frame |
| A feature inside Univer | Its mobile plugin | Left out on a phone when it is an interface with no mobile part |

The Office editors are one module each for both form factors. On a phone they register Univer's mobile workbench and swap every desktop interface plugin for its mobile part by name ([phone.ts](../../modules/office/client/phone.ts), one list per product); a plugin without an interface stays; a desktop interface with no mobile part is left out, as Google's phone editors offer less than their desktop ones. The editor shell then keeps one row: the way home, the name, where it is saved, sharing.

Univer 1.6.0 adds the PDF page overview, editing tools and print menu on a phone. The SDK starts readers in its read-only viewer; printing follows the file’s print permission. Sheets' version history has a mobile part whose name differs from its desktop plugin's, so `phone.sheet.ts` pairs the two, as every list does for the workbench. These features in the other editors still have only a desktop UI plugin, in 1.6.0 and in 1.6.1, the latest release on 2026-11-25:

| Editor | Left out on a phone |
| --- | --- |
| Sheets | Notes, pivot charts, slicers |
| Docs, Smart Docs | References, the table of contents, structured fields, version history |
| Slides | Version history |
| Smart tables | Comments, version history |
| Whiteboards | Ink, formulas in LaTeX on the board, version history |

Each comes back when a Univer release adds its mobile part, with no change here but the list in `phone.<product>.ts`; `modules/office/client/phone.test.ts` fails on the upgrade that brings one and names it. Drive and the file apps share their file actions across form factors. On a phone they start in list view, put search above the files, keep New within reach, and open navigation in a modal drawer. A person can choose grid view on the phone independently of their desktop preference. The signed-in mobile web comparisons are tracked in [Drive](../ui/drive.md#on-a-phone) and [the Office home pages](../ui/home.md#on-a-phone).

## 2. The protocols native apps speak

Univer has no native SDK, so an app draws lists, navigation and notifications natively and opens documents in a WebView on the page's mobile editors. Everything else is protocol:

| Concern | Protocol | Today | Package |
| --- | --- | --- | --- |
| Calls | HTTP with JSON: the capabilities at `/workspace-api/capabilities/<id>`, described by OpenAPI at `/workspace-api/openapi.json`; errors as `{ code, message }` with the codes of `platform/core/src/errors.ts` | Built for Drive and Office; the page's own routes join in W5 | W5 |
| Who is calling | OAuth 2.1 with the workspace as the authorization server: authorization code with PKCE for apps (RFC 8252), refresh tokens bound to the app, revocation; the same tokens open MCP with accounts | Built ([decision 0023](../decisions/0023-apps-sign-in-with-oauth.md)) | K1, beside W4 |
| Request ids | `x-request-id` on every answer, kept from the caller when it sends one | Built | |
| Health | `/workspace-api/health/live` and `/health/ready` | Built | |
| Links | `https://<workspace>/d/<id>` for every file, folder and project; the server answers Apple's `/.well-known/apple-app-site-association` and Android's `/.well-known/assetlinks.json` for the apps the deployment names (`WORKSPACE_APPLE_APPS`, `WORKSPACE_ANDROID_APPS`) | Built | |
| Live changes | One WebSocket per client carrying events in the envelope of [platform/core/src/event.ts](../../platform/core/src/event.ts), filtered by what the caller may read: `/workspace-api/live` with the subprotocol `open-workspace.live.v1` and the messages of [platform/core/src/live.ts](../../platform/core/src/live.ts); a session cookie or an app's bearer token; resumed after the last event received | Built ([decision 0037](../decisions/0037-live-channel.md)); across machines with N3 | K2 |
| Push | A notifications module that renders a notification per recipient and sends it through APNs and FCM, with the device's token registered by the app. For calls, a VoIP push that iOS reports to CallKit, a time-sensitive notification in mainland China where CallKit is not allowed, and the phone makers' push services where Google's messaging is missing (RTC-056). The app registers with `notifications.device.register` and reads `PushPayload` of [platform/core/src/notification.ts](../../platform/core/src/notification.ts) | Built ([decision 0052](../decisions/0052-notifications-rendered-per-reader.md)), against a stand-in for the services; on real devices with R10 | K3, R10 |
| Voice input | One session whatever the engine: `POST /workspace-api/models/voice/sessions` answers which engine listens. With the server's, a WebSocket `/workspace-api/models/voice` (subprotocol `open-workspace.voice.v1`) carries PCM audio one way and text the other, on the messages of [platform/core/src/voice.ts](../../platform/core/src/voice.ts); with the phone's own on-device recognizer, the app recognizes by itself and reports how the session ended, and no audio or text reaches the server ([design/voice-input.md, section 5.4](voice-input.md#54-the-native-apps)) | Built for the page; the apps use the same calls | V1, V4 |
| Uploads | Resumable: a file is sent in parts, each acknowledged with its offset, so a phone that loses its network goes on where it stopped | Built: tus 1.0 after `drive.upload.start` (K4) | K4, with W11 |
| Documents | The page's mobile editors in a WebView, opened with a short-lived embedded session for one file (MOD-02): `identity.embed.session.create` with the app's token, `/embed/editor?host=app`, and the messages `ready`, `open`, `saved`, `error`, `close` and `closed` over the app's bridge ([guide](../guides/embedding.md#in-a-native-apps-webview)) | Built | K5, with W10 |
| Lists that change | A change feed with a cursor, so an app asks what changed since it last looked | Not built | W9 |
| Chat and calls | Their own protocols, written as public protocols from their first package: the chat provider's, and the call signaling with its conformance kit ([requirements](../requirements-rtc-meet.md#6-signaling-media-and-network)) | Not built | M1, R3, R10 |

## 3. Compatibility

A native app is released through app stores and lives on phones for months, so what it relies on changes by rules:

- A capability is `<id>` at a `version`. Within a version, a change only adds: a new optional input, a new output field, a new error code a caller already handles as unknown. Anything else is a new version, served beside the old one.
- An old version is served for at least two releases after its successor, and its definition says when it goes.
- Each release publishes its OpenAPI description and the event definitions as artifacts, and the contract tests that hold the server to them. A native repository generates its client from the OpenAPI and runs the contract tests against a server of the release it targets.
- Links, the association files, the sign-in parameters and the event envelope are versioned with the protocol and change only by a new version.

## 4. What a native repository receives

The OpenAPI description of a release; the contract tests; the link format and how to claim it; the client registration for sign-in (K1); the event types (K2), the push payloads (K3), the WebView's messages for documents (K5), and the call signaling with its conformance kit (R10). Each comes with the package that builds it, and `docs/preparation.md` lists the accounts the apps need: an Apple developer team, a Google Play developer account, the APNs key with VoIP pushes, the FCM project, and the phone makers' push accounts.
