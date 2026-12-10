# Notifications

Tells each person what concerns them, in their language and time zone: a list in the page behind a bell, desktop notifications in the browser, and push to their phones.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | K3, in the [roadmap](../../docs/roadmap.md#clients-phones-and-apps-of-their-own); R10 and G7 build on it; MN1 (mentions told after a delay, [decision 0094](../../docs/decisions/0094-mentions-held-then-told-and-in-the-editors.md)) |
| Requirements | GLB-025 (rendered per recipient), PEO-006 (told once), PEO-005 (a mention without access), RTC-056 (calls on a closed phone), MOD-01 (native apps on published protocols), AGF-001 (every action a capability) |
| Read first | [design/clients.md](../../docs/design/clients.md), section 2; decisions [0013](../../docs/decisions/0013-clients.md), [0015](../../docs/decisions/0015-calls-meetings-and-minutes.md) and [0052](../../docs/decisions/0052-notifications-rendered-per-reader.md) |
| Depends on | `platform/core` (the contract, `notification.ts`), `platform/server-core` (the port, events, tasks, settings), `platform/intl` (messages and formats), `platform/database` (its tables) |
| Today | MN1: a mention is recorded at once and its person told only after the organization's delay (`notifications.mention.delaySeconds`, 5 seconds, Gmail's default for Undo Send; 0 tells at once). `server/mentions.ts` holds it for every app that publishes `<module>.mention.created`, and Chat's notification of a mention under the same key: a stored row and a task due when the delay ends (migration 827), told exactly once through `notify`, dropped when its author undoes it, when `<module>.mention.removed` or `chat.message.removed` says it is gone, or when the person left the organization or can no longer read the place. `notifications.mention.pending` and `.undo` over HTTP, MCP, the command line and flows, three events about the author's inbox, the organization's switch for attention cards (`notifications.attention.cardsEnabled`), both in Admin › Apps › Notifications. Tested by `server/mentions.test.ts`, `apps/api/src/mention-delay.test.ts` (both databases, HTTP and MCP) and `tests/mention-delay.spec.ts`. AP3: requests are told through the request service's `listen` (`server/requests.ts`): the deciders in turn when a request is made or passes to them, in the list, on phones and by mail, with the link that decides it; whoever asked when it ends. They are the app `requests` in a person's settings. K3 is built and on main. `server/`: the `NOTIFICATIONS` port, the events listened to (`<module>.mention.created`, `chat.notification.created`, `rtc.invitation.*`), notifications kept per person and business key and rendered per reader, twelve capabilities over HTTP, MCP, the command line and flows, five events on the person's inbox, and push through APNs (alerts and VoIP), FCM, Huawei, Honor, Xiaomi, OPPO and vivo, with devices revoked by their person, their app's grant, their service or their membership. `client/`: the bell in every header with its panel, desktop notifications through the browser's Notification API, and the page with the list and the settings. The push services are exercised against a stand-in (`tests/support/push-services.mjs`), not against the real ones. G7: a notification a module asks to send by mail (`NotificationRequest.mail`) is written, in the task `notifications.mail.send`, in its recipient's language, format region and time zone as they are when it leaves, sent once to their address through `OUTBOUND_MAIL` with a calendar's iTIP part as handed over, and not sent once taken back; `notifications.mail.enabled` turns it off for an organization. A server for the tests whose fixture catches it keeps it in the fixture's outbox (`server/mail.test.ts`, `apps/api/src/communication-time.test.ts`). K3, the owner's decision of 2026-11-25: the module `outbound` of this package (`server/outbound/`) provides `OUTBOUND_MAIL`, so the workspace's own mail (invitations, notification mail, notices) leaves as each organization's administrators chose in Admin › Apps › Workspace mail: through the organization's own mail server where an app registers one, or an SMTP relay, from `no-reply` at the primary verified domain under the organization's name unless set; sealed and queued as the task `outbound.message.send` with retries, audited, told as `outbound.message.sent` or `.failed`, with `outbound.sender.get` and `outbound.message.test`; without a choice nothing is queued and callers are told `not_configured`. Administrators' notices (`notifications.notice.send`, `.list`) reach everyone, a group with its nested groups, or one person, in the bell, on phones and by mail as chosen, each reader in their language (migration 229). Tested by `server/outbound/sender.test.ts` and `apps/api/src/workspace-mail.test.ts` on both databases over HTTP and MCP; `tests/workspace-mail.spec.ts` is written and not run. The Mail module registers the organization's Stalwart as its own mail server (E1, `modules/mail/server/outbound.ts`). X9: its runbook for an administrator's agent, `skills/admin-workspace-mail`, added by the outbound module, is added to the server's skills as it starts. |

## Owns

- What each person was told: one notification per organization, person and business key, kept as a message id with typed parameters
- Each person's choice per app: in the list, on their phones
- The devices registered for push, and the record of what was sent to each
- The mentions held before their people are told, and the delay they are held for
- The push providers and their credentials, which are settings of type secret
- Administrators' notices, and what became of the workspace's own mail per organization
- How the workspace's own mail leaves (the `outbound.*` settings), the relay's password being a secret

## Offers to others

- The `NOTIFICATIONS` port ([platform/server-core/src/notifications.ts](../../platform/server-core/src/notifications.ts)): `catalog` to register a module's notification texts, `notify` to tell people once per key, `withdraw` to take back what is unread
- Listening: a module that publishes `<module>.mention.created` with the data of PE1's `MentionCreated` needs nothing else to have its people told; it publishes `<module>.mention.removed` when a mention is gone, so that one still held tells nobody (MN1)
- Capabilities: `notifications.notification.list`, `.count`, `.read`, `.remove`, `.test`; `notifications.preference.get`, `.update`; `notifications.device.register`, `.list`, `.revoke`; `notifications.status.get`; `notifications.mention.pending`, `.undo`, for a mention's author; for administrators, `notifications.notice.send`, `.list`
- Events, each about the person's inbox (`notifications.inbox`): `notifications.notification.created`, `.read`, `notifications.preference.changed`, `notifications.device.registered`, `.revoked`; `notifications.mention.held`, `.dropped`, `.told`, each about the inbox of the mention's author; and `notifications.notice.created`, `.sent`
- `OUTBOUND_MAIL` ([platform/server-core/src/outbound-mail.ts](../../platform/server-core/src/outbound-mail.ts)), from the module `outbound`: `send`, `ready`, and `register` for the organization's name and domains and its own mail server; its capabilities `outbound.sender.get`, `outbound.message.test`, its events `outbound.message.sent`, `.failed`, and its settings `outbound.*` ([guides/workspace-mail.md](../../docs/guides/workspace-mail.md))
- The push payload, version 1, for the native repositories ([platform/core/src/notification.ts](../../platform/core/src/notification.ts), `PushPayload`)
- For the page: a place in every header (`header` in an app's manifest), which the bell uses

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| K3 | The module: the port and the listened events, rendering per reader, the list with its bell, desktop notifications, settings per app, devices, push through APNs, FCM and five phone makers' services, VoIP pushes for calls | done, 2026-11-22: `modules/notifications/server/service.test.ts`, `apps/api/src/notifications.test.ts`, `tests/notifications.spec.ts` |
| R10 | [Native call payloads, regional and manufacturer routing, Admin checks and client reference](../../docs/protocols/rtc/README.md) | Worker, protocol and browser verified locally; four physical-device profiles await operator verification |
| G7 | Notification mail, on the same texts and rendering | in progress: built, rendered per recipient and sent once (`server/mail.test.ts`; through the calendar's invitations in `apps/api/src/communication-time.test.ts`, both databases); sent through `OUTBOUND_MAIL` since K3's second step |
| AP3 | Requests told to their deciders and their askers, with the link that decides (AGP-033) | implemented on `wp/ap3-requests-confirmations`: `apps/api/src/requests.test.ts` |
| K3, 2026-11-25 | The owner's decision: the workspace's own mail through `OUTBOUND_MAIL` as each organization chose, with its state, test and DNS guide in Admin; administrators' notices by bell, push and mail | in progress on `wp/k3-workspace-mail-and-notices`: `server/outbound/sender.test.ts`, `apps/api/src/workspace-mail.test.ts` (both databases, HTTP and MCP); `tests/workspace-mail.spec.ts` written, not run. The Mail module does not register its Stalwart with the sender yet |
| MN1 | Mentions told after the organization's delay and undone before it, for every app; the switch for attention cards ([PLAN.md](PLAN.md#mn1-in-progress)) | in progress on `wp/mn1-mention-delay`: `server/mentions.test.ts`, `apps/api/src/mention-delay.test.ts` (both databases, HTTP and MCP), `tests/mention-delay.spec.ts` |
| Later | Group mentions told to the group's members; a resource's name in a notification's text, read with the reader's access; quiet hours; a digest | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A notification is never a stored sentence. A module hands over a message id of its own catalog with typed parameters, and the text is rendered for whoever reads it, when they read it and when it is sent.
- `notify` reads nothing of another module, so a module may call it inside its own transaction.
- A push carries what the phone must show and where it leads, never a document's content.
- A notification from the recipient's own agent includes its current name, face and state in the version-1 payload. On an HTTPS installation, FCM can show the static PNG. APNs carries the same artwork URL for the native notification service extension. Opening the drawing requires only its shape and colors. Human and organization senders keep their own attribution.
- Nothing claims a push was delivered: a delivery records that the service took it.
- The delay before a mention is told is kept here and nowhere else: no module and no page holds a timer for it. This serves the `notice` and `discuss` stages of a decision (decision 0094, point 8; proposed, for the owner to confirm).
