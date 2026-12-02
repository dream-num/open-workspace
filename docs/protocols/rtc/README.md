# Native calls

Native apps sign in as the employee with an OAuth authorization-code grant and PKCE. Use the same published capabilities as Meet and Chat and the signaling socket returned by the join. Register each installation with `notifications.device.register` after sign-in and on token refresh. Supply the provider, app id, ordinary push token and user-visible device name. An eligible iOS installation can also provide its PushKit token. The workspace checks current membership, device ownership and the app grant before sending.

## Checking a deployment

1. Open **Admin → Apps → Mobile push → Configure provider credentials**. Configure the appropriate APNs team, key ID, signing key and environment, FCM service account or manufacturer app credentials. The secret editor is write-only. The mobile push page shows whether the required values exist. Deployment administrators control service URLs. An organization can use its own credentials and turn push on or off.
2. From the registered account, select **Send a test notification**. Each device shows the worker's latest outcome. A provider can accept, reject or invalidate a device. Pending means the worker has yet to record a final receipt. Open the phone to confirm delivery. These ordinary notification tests use each provider's standard channel.
3. For an approved manufacturer native-call integration, configure the **Manufacturer call gateway URL** at deployment scope, set the organization's bearer token, and select **Check call gateway**. A successful probe verifies authenticated protocol support. Then enable **Dedicated Android manufacturer call gateway** for the organization. Normal messages keep using their registered provider.
4. Sign a second employee into Chat and call the first employee from a direct conversation. With the target app closed and the device locked, observe the OS notification or incoming-call interface. Answer once from another device and repeat with the caller cancelling. Try with the stop push withheld, then reconnect and let another invitation expire offline. Record the app build, region, OS, provider and observed receipt, ring, answer and stop for each phone.

| Target | Incoming path | Field verification |
| --- | --- | --- |
| iOS app permitted to use CallKit | APNs VoIP to its PushKit token. Report the incoming call promptly using the stable native UUID for this invitation. | Pending operator's signed app and iPhone |
| Mainland China iOS app using ordinary push | Register its ordinary APNs token. The time-sensitive alert opens the app's call screen. Inspect the device's notification permissions and Focus settings. | Pending operator's regional app and iPhone |
| Android with Google services | High-priority FCM data message. Bind to Android's Telecom or CallStyle APIs and their OS permissions. | Pending operator's FCM project and Android phone |
| Android without Google services | Huawei, Honor, Xiaomi, OPPO or vivo standard notification, or the operator's approved native call channel through the dedicated gateway. A standard notification may deliver its data only when tapped. | Pending operator's manufacturer entitlements, installed SDKs and phone |

Apple reserves VoIP pushes for incoming calls. The workspace sends withdrawals through standard background APNs to the ordinary token. iOS may delay or drop background pushes, particularly after force quit. Android also varies by background state, device settings and manufacturer. The native app that displays a ring must observe current RTC state and the original expiry. [Apple PushKit](https://developer.apple.com/documentation/pushkit/responding-to-voip-notifications-from-pushkit), [Apple background delivery](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app), [Android CallStyle](https://developer.android.com/develop/ui/views/notifications/call-style), [FCM priorities](https://firebase.google.com/docs/cloud-messaging/android-message-priority), [Honor push and VoIP](https://developer.honor.com/cn/kitdoc?category=基础服务&docId=introduction.md&kitId=11002&navigation=guides), [Xiaomi VoIP Service Kit](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2244).

## Ring, answer and withdraw

Read the versioned `ow` payload. A call carries its workspace, call ID, ring state and an absolute `expiresAt` in Unix milliseconds. Call `rtc.call.ringing` as the signed-in recipient. Apply live notification/RTC changes while the client is connected and reconcile when it restarts or returns to the foreground. Keep one native call UI per invitation; dismiss it on an answer, withdrawal, lost admission or the original deadline. Record terminal IDs at least until expiry so that a replay cannot start the same call again.

[incoming.mjs](incoming.mjs) implements those transitions. Inject the account's `list` function, native `show` and `end`, and a persistent Map-compatible `ended` store per workspace/account. Bind both native callbacks to the same OS call UUID. `push(payload, mustReport)` reports an incoming PushKit callback promptly when the platform requires reporting; a stale required report ends immediately. `refresh()` checks the server, including after a lost stop. The handler polls only while ringing and sets an independent deadline even if the server is unreachable. Restore native UI state on process resume; feed any still-present OS call through the same reconciliation. Schedule the OS UI's timeout where the platform supports it, since a suspended process cannot run JavaScript timers. OPPO/vivo ordinary display-only interfaces receive no blank withdrawal alert.

On the recipient's explicit action, use `rtc.call.answer` with the call ID and `accept: true` or `false`. The answer, another device's answer and the caller's `rtc.call.leave` flow through the same authoritative invitation lifecycle. Media needs a fresh join grant bound to that employee, call, endpoint and epoch.

## Dedicated manufacturer call gateway

The workspace sends JSON via HTTPS to a deployment-controlled address using the organization's bearer token. Loopback HTTP is available for local verification. The Admin probe posts `{"check":"ows.native-calls.v1","workspace":"…"}` and expects a successful status plus `{"protocol":"ows.native-calls.v1"}`. It sends no device token and rings no phone.

Each enabled call delivery carries `{service, appId, token, payload}` and an `Idempotency-Key` scoped to that workspace, device, call and state. Translate the ring/stop payload into the approved service for that installed app. Keep that key across retried submissions and reject expired or superseded rings. Return 2xx on acceptance, 410 for an invalid device, 429 or 5xx for temporary failure, and another non-success code for permanent refusal. A failed dedicated channel records a failure; the worker never sends another ordinary ring for the rejected attempt. Retain only redacted operational evidence.

## Signaling versions and conformance

Open the join's `/workspace-api/rtc/signaling` WebSocket using the authenticated session cookie or native app's bearer credential. Offer `open-workspace.rtc.v2` and/or `open-workspace.rtc.v1`. Use the selected subprotocol's version in every frame. A v1-only client continues to receive v1 replies and changes when other participants join using v2. In v2, `session.open` also returns `signalingVersion: 2`. Unknown methods get `unsupported/unknown_method`. A version inconsistent with the negotiated socket gets `unsupported/unsupported_version`. Full message types, media negotiation order and errors are in the [public wire contract](../../../platform/core/src/call-signaling.ts).

The [v1](v1.json) and [v2](v2.json) fixtures exercise opening, synchronizing, unknown methods, wrong frame versions, Opus receive-transport creation and leaving. Native projects can load them directly or call `verifySession(fixture, joined, exchange)` from [conformance.mjs](conformance.mjs) against their own live socket. The workspace runs this workflow with two separately authorized app clients. Use an isolated test deployment for a captured replay. Keep only the negotiated `protocol`, the synthetic `joined` identifiers (`callId`, `endpointId`, `mediaEpoch`) and each correlated reply under `replies`; redact network credentials, personal details, grants and other identifiers before sharing.

```sh
node docs/protocols/rtc/conformance.mjs docs/protocols/rtc/v1.json captured-v1.json
node docs/protocols/rtc/conformance.mjs docs/protocols/rtc/v2.json captured-v2.json
node --test scripts/rtc-incoming.test.mjs
```

Local coverage includes the [real Chat-to-push worker](../../../apps/api/src/notifications.test.ts), [versioned socket clients](../../../apps/api/src/rtc-media.test.ts), [two browsers with real mediasoup](../../../tests/meet-media.spec.ts) and the [Admin configuration and receipt UI](../../../tests/notifications.spec.ts). The gateway fixtures use locally generated test credentials.
