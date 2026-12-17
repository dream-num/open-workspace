# Notifications: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## Every step

R10's installed-app and physical-device checks are tracked in the [native call guide](../../docs/protocols/rtc/README.md). Local tests exercise real workers against provider adapters, both databases, the reference receiver and the Admin credential/receipt page.

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- A new kind of notification is a message in its module's catalog, registered through the port, with Chinese beside the English.
- A new push service is one provider in `server/push/`, its settings in `server/settings.ts`, and its part of the stand-in in `tests/support/push-services.mjs`.

## K3, done

- [x] The contract in `platform/core/src/notification.ts` and the port in `platform/server-core/src/notifications.ts`
- [x] The repository with its contract tests, in memory, SQLite and PostgreSQL (migration 130)
- [x] Rendering per reader: catalogs by language, people by id, instants in the reader's zone with the zone they were planned in
- [x] The service: told once per key, the list, read and unread, removal, withdrawal, retention
- [x] The events listened to, by declared type: mentions of any module, Chat's notifications, the invitations of calls
- [x] Devices: registered by an app's grant or by the person, revoked by the person, the grant, the service or the membership
- [x] Push: APNs alerts and VoIP, FCM, Huawei, Honor, Xiaomi, OPPO, vivo; retries; the stand-in
- [x] Capabilities over HTTP, MCP, the command line and flows; events on the person's inbox, carried by the live channel
- [x] The page: the bell in every header, its panel, desktop notifications, the page with the list, the settings and the phones
- [x] Acceptance: a mention reaches a phone that is closed; a revoked device gets nothing; rendered in the recipient's language and zone

## G7, in progress

- [x] `NotificationRequest.mail` in the core, a language and an iTIP part in `OUTBOUND_MAIL` in server-core
- [x] The task `notifications.mail.send`: rendered for the recipient when it leaves, sent once, recorded among the deliveries, not sent once taken back, retried when refused
- [x] `notifications.mail.enabled`; the fixture's outbox for the tests (`notificationsfixture.mail.catch`, `.list`)
- [x] A provider of `OUTBOUND_MAIL`: the module `outbound`, by the owner's decision of 2026-11-25

## K3, the owner's decision of 2026-11-25, in progress

- [x] The contract by addition: `ready`, `register` and the message's organization in `OUTBOUND_MAIL`; the sender's view, DNS records and notices in the core
- [x] Migration 229: notices, notifications kept only for phones and mail, what became of each organization's mail; contract tests on the three stores
- [x] The module `outbound`: settings, the SMTP relay over node:net and node:tls, the organization's own server through what registers, sealed and queued sends with retries, audit, events, `outbound.sender.get`, `outbound.message.test`
- [x] The organization registers its name and verified domains, and mails an invitation only where its mail leaves
- [x] Notices: `notifications.notice.send`, `.list`, a task that tells the audience in batches as the administrator, bell, push and mail as chosen
- [x] Admin › Apps › Workspace mail with the state, the test and the DNS guide; Admin › Directory › Notices
- [x] Tests over HTTP and MCP on both databases; the browser test written
- [x] The Mail module registers `open-workspace-mail` as the organization's own mail server (`OUTBOUND_MAIL.register`), with its DKIM key and host
- [ ] Identity asks `ready()` before it promises a recovery link by mail (DESIGN.md, "Open")

## MN1, done

The follow-up in [decision 0121](../../docs/decisions/0121-notification-feeds.md) shares a delivery across app views. Test paging, revocation and out-of-order reads in `apps/api/src/mention-delay.test.ts`. Exercise the installed and disabled states in `tests/notification-feeds.spec.ts`, and open the targets in `tests/office-mentions.spec.ts` and `tests/office-comment-navigation.spec.ts`.

Mentions told after the organization's delay and undone before it ([decision 0094](../../docs/decisions/0094-mentions-held-then-told-and-in-the-editors.md), points 2 and 3; issue #1290). The acceptance scenarios of the [roadmap's row](../../docs/roadmap.md#one-drive-and-one-set-of-people), each with the test that holds it:

| Scenario | Test |
| --- | --- |
| A mention is told only after the organization's delay, once | `server/mentions.test.ts`; `apps/api/src/mention-delay.test.ts` on both databases; `tests/mention-delay.spec.ts` (Chat, To-dos) |
| A mention undone or removed before the delay ends is never told | The same three |
| The author sees the platform's notice "will be notified in N seconds" with Undo | `tests/mention-delay.spec.ts`; `platform/client-core/src/people/mention-notice.test.ts` |
| The delay is held on the server: a page opened again shows the notice again, a restart loses nothing, and a program's mention is held the same way | `tests/mention-delay.spec.ts` (the page opened again); `server/mentions.test.ts` (the restart, an interrupted telling); `apps/api/src/mention-delay.test.ts` (a program over MCP) |
| Whoever lost access to the place, or left, before the delay ends is told nothing | `server/mentions.test.ts`; `apps/api/src/mention-delay.test.ts` (access revoked in Drive) |
| The delay is the organization's setting with a published default; 0 tells at once | `apps/api/src/mention-delay.test.ts`; `tests/mention-delay.spec.ts` (Admin) |
| A card is shown only where the organization has cards on | `server/attention.test.ts`; `tests/mention-delay.spec.ts` (Admin) |
| A removal handled before its mention, or an event handed on again, tells nobody | `server/mentions.test.ts`; `apps/api/src/mention-delay.test.ts` (ten make-and-remove pairs at the worker's own pace, and a to-do's mention handed on again, both databases) |
| In Chat the message is delivered at once and only the mention's alert is held, for a name and for everyone; Undo or an edit takes the alert back | `modules/chat/server/service.test.ts`; `apps/api/src/mention-delay.test.ts` (both databases); `tests/mention-delay.spec.ts` |
| PAT-07 with Chat and to-dos: told once for each mention | `server/mentions.test.ts` (one held mention for Chat's two events, in either order; a person named again is a new mention); `apps/api/src/mention-delay.test.ts` (To-dos, also added again) |

- [x] The contract in `platform/core/src/mention.ts`: the removal, the held mention, the capabilities and events, the delay's setting
- [x] Migration 829 and the repository on memory, SQLite and PostgreSQL, with contract tests; `db:move` copies the table
- [x] `server/mentions.ts`: held for the delay, told exactly once by the worker, dropped when undone, removed, deleted or no longer readable
- [x] `notifications.mention.pending` and `.undo` over HTTP, MCP, the command line and flows; three events about the author's inbox
- [x] The organization's switch for attention cards, and both settings in Admin › Apps › Notifications
- [x] `MentionNotice` in the client core; Chat and To-dos publish the removal and show the notice
- [x] After review: holding and cancelling independent of the order and the number of deliveries (rows with a state and the newest event's order); asking again fails closed; a sweep; `author.for`
- [x] The owner's rule for Chat (2026-12-10): the message at once, only the mention's alert held; `chat.alert.requested`, `MENTION_DELAY`, the told event naming the place
- [x] After the third review: a member's own choices reach nobody else. `chat.alert.requested` (version 2) names only the member and the message; whether an alert tells anything is asked of Chat when it is due (`MENTION_ALERTS`). `server/mentions.test.ts`; `apps/api/src/mention-delay.test.ts` (both databases: another member's live channel and program, the outbox)
- [x] After the fourth review: a person named again by a later request once their earlier mention there ended is a new mention, held with its notice and told again, whatever they did with the earlier notification, which gives way to it; told exactly once per mention by the notification's own id. `server/mentions.test.ts`; `apps/api/src/mention-delay.test.ts` (To-dos, kept and removed alike, the same day and a day later, an event handed on again; both databases)
- [x] The side-by-side with a Google product: there is none for a delayed mention; the notice is recorded as a deliberate difference in [docs/ui/README.md](../../docs/ui/README.md#people)
- [ ] Not part of MN1 (issue #1290, "Do not"): whether a mention is also delivered into a Chat conversation (decision 0094, "Open"), asked of the owner

## What needs the real services

The providers are written from each service's published server API and run against the stand-in. Before a release that ships the native apps, each is run once against the real service with the accounts [docs/preparation.md](../../docs/preparation.md) lists: an APNs key with VoIP pushes, an FCM project, and the app's accounts with Huawei, Honor, Xiaomi, OPPO and vivo. What to check there: that a token of each kind is accepted, the exact answers for a token that is gone, and the makers' message classifications for calls.
