# Notifications: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## Every step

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
- [ ] A provider of `OUTBOUND_MAIL` (DESIGN.md, "Open")

## What needs the real services

The providers are written from each service's published server API and run against the stand-in. Before a release that ships the native apps, each is run once against the real service with the accounts [docs/preparation.md](../../docs/preparation.md) lists: an APNs key with VoIP pushes, an FCM project, and the app's accounts with Huawei, Honor, Xiaomi, OPPO and vivo. What to check there: that a token of each kind is accepted, the exact answers for a token that is gone, and the makers' message classifications for calls.
