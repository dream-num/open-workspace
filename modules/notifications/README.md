# Notifications

Tells each person what concerns them, in their language and time zone: a list in the page behind a bell, desktop notifications in the browser, and push to their phones.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | K3, in the [roadmap](../../docs/roadmap.md#clients-phones-and-apps-of-their-own); R10 and G7 build on it |
| Requirements | GLB-025 (rendered per recipient), PEO-006 (told once), PEO-005 (a mention without access), RTC-056 (calls on a closed phone), MOD-01 (native apps on published protocols), AGF-001 (every action a capability) |
| Read first | [design/clients.md](../../docs/design/clients.md), section 2; decisions [0013](../../docs/decisions/0013-clients.md), [0015](../../docs/decisions/0015-calls-meetings-and-minutes.md) and [0052](../../docs/decisions/0052-notifications-rendered-per-reader.md) |
| Depends on | `platform/core` (the contract, `notification.ts`), `platform/server-core` (the port, events, tasks, settings), `platform/intl` (messages and formats), `platform/database` (its tables) |
| Today | K3 is built and on main. `server/`: the `NOTIFICATIONS` port, the events listened to (`<module>.mention.created`, `chat.notification.created`, `rtc.invitation.*`), notifications kept per person and business key and rendered per reader, twelve capabilities over HTTP, MCP, the command line and flows, five events on the person's inbox, and push through APNs (alerts and VoIP), FCM, Huawei, Honor, Xiaomi, OPPO and vivo, with devices revoked by their person, their app's grant, their service or their membership. `client/`: the bell in every header with its panel, desktop notifications through the browser's Notification API, and the page with the list and the settings. The push services are exercised against a stand-in (`tests/support/push-services.mjs`), not against the real ones. G7: a notification a module asks to send by mail (`NotificationRequest.mail`) is written, in the task `notifications.mail.send`, in its recipient's language, format region and time zone as they are when it leaves, sent once to their address through `OUTBOUND_MAIL` with a calendar's iTIP part as handed over, and not sent once taken back; `notifications.mail.enabled` turns it off for an organization. Nothing provides `OUTBOUND_MAIL` yet, so a deployment sends no notification mail until something does; a server for the tests keeps it in the fixture's outbox (`server/mail.test.ts`, `apps/api/src/communication-time.test.ts`). |

## Owns

- What each person was told: one notification per organization, person and business key, kept as a message id with typed parameters
- Each person's choice per app: in the list, on their phones
- The devices registered for push, and the record of what was sent to each
- The push providers and their credentials, which are settings of type secret

## Offers to others

- The `NOTIFICATIONS` port ([platform/server-core/src/notifications.ts](../../platform/server-core/src/notifications.ts)): `catalog` to register a module's notification texts, `notify` to tell people once per key, `withdraw` to take back what is unread
- Listening: a module that publishes `<module>.mention.created` with the data of PE1's `MentionCreated` needs nothing else
- Capabilities: `notifications.notification.list`, `.count`, `.read`, `.remove`, `.test`; `notifications.preference.get`, `.update`; `notifications.device.register`, `.list`, `.revoke`; `notifications.status.get`
- Events, each about the person's inbox (`notifications.inbox`): `notifications.notification.created`, `.read`, `notifications.preference.changed`, `notifications.device.registered`, `.revoked`
- The push payload, version 1, for the native repositories ([platform/core/src/notification.ts](../../platform/core/src/notification.ts), `PushPayload`)
- For the page: a place in every header (`header` in an app's manifest), which the bell uses

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| K3 | The module: the port and the listened events, rendering per reader, the list with its bell, desktop notifications, settings per app, devices, push through APNs, FCM and five phone makers' services, VoIP pushes for calls | done, 2026-11-22: `modules/notifications/server/service.test.ts`, `apps/api/src/notifications.test.ts`, `tests/notifications.spec.ts` |
| R10 | Incoming calls in the native apps on the VoIP and call payloads, against real devices | planned |
| G7 | Notification mail, on the same texts and rendering | in progress: built, rendered per recipient and sent once (`server/mail.test.ts`; through the calendar's invitations in `apps/api/src/communication-time.test.ts`, both databases); no module provides `OUTBOUND_MAIL` yet |
| Later | Group mentions told to the group's members; a resource's name in a notification's text, read with the reader's access; quiet hours; a digest | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A notification is never a stored sentence. A module hands over a message id of its own catalog with typed parameters, and the text is rendered for whoever reads it, when they read it and when it is sent.
- `notify` reads nothing of another module, so a module may call it inside its own transaction.
- A push carries what the phone must show and where it leads, never a document's content.
- Nothing claims a push was delivered: a delivery records that the service took it.
