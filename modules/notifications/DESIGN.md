# Notifications: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). The choices with alternatives are in [decision 0052](../../docs/decisions/0052-notifications-rendered-per-reader.md).

## Shape

```text
a module ── NOTIFICATIONS.notify ──┐
events (mentions, Chat, calls) ────┤   service.ts ── repository (notifications, preferences, devices, deliveries)
                                   └──▶   │  ├─ event notifications.notification.created ─▶ live channel ─▶ the bell, the desktop
                                          │  └─ task notifications.push.send ─▶ provider ─▶ APNs · FCM · Huawei · Honor · Xiaomi · OPPO · vivo
the page, programs, native apps ── capabilities ──▶ list · read · remove · preferences · devices
```

| File | Holds |
| --- | --- |
| `server/service.ts` | Everything the port, the capabilities and the tasks run |
| `server/sources.ts` | The events listened to and what each becomes |
| `server/mentions.ts` | Mentions held for the organization's delay: holding, undoing, dropping, telling once (MN1) |
| `server/render.ts` | A message id with parameters into a sentence for one reader |
| `server/push/` | One provider per service, on Node's own `http2`, `fetch` and `crypto` |
| `server/capabilities.ts`, `settings.ts` | The capabilities and the settings |
| `server/messages.ts`, `messages.zh-CN.ts` | The texts of the notifications this module writes itself |
| `server/fixture.ts` | A module for the tests alone: a mention event of its own, the port, and the stand-in's addresses |
| `client/Bell.tsx`, `List.tsx`, `Notifications.tsx` | The bell and its panel, the list, the page with the settings |

## Contracts

In `platform/core/src/notification.ts`: `NotificationRequest` (what a module hands over), `NotificationView` (what a reader gets), `NotificationPreference`, `DeviceRegistration` and `DeviceView`, `PushPayload`, and the five events.

**Two ways in.** A module that only publishes what happened is listened to: any `<module>.mention.created` (PE1's `MentionCreated`: the mention with its resource and anchor, the author, whether the person could open the place), `chat.notification.created` (its subject is the person; `reason` is direct, mention, thread or all), and `rtc.invitation.offered`, `.answered` and `.closed`. The types are found among those the loaded modules declare, so a module that is not installed is not waited for. A module with more to say uses the port: it registers its texts once with `catalog(module, { "en-US": …, "zh-CN": … })` and calls `notify(context, request)`.

In `platform/core/src/mention.ts` (MN1): `MentionRemoved` with the declaration of `<module>.mention.removed`, the delay's setting key with its default and its most, `PendingMention`, what `notifications.mention.pending` answers, the two capability ids and the three events about the author's inbox.

**Told once.** `key` is the business id of what happened. One notification is kept per organization, person and key, by a unique index, so a second delivery of an event, a retry, or two events about the same place tell nobody twice. For the listened events the key is made from the place, `place:<resource type>:<resource id>:<anchor kind>:<anchor id>`, so that Chat's notification of a message and a mention event of the same message are one.

**The push payload**, version 1. Every service carries the same object: under `ow` in an APNs payload, and as the JSON text of the `ow` entry of the other services' data. The title and the text are in the service's own fields, already in the person's language.

| Kind | Service request | Payload |
| --- | --- | --- |
| A notification, iOS | `apns-push-type: alert`, topic the bundle id, `aps.alert`, `badge`, `thread-id` the app, `interruption-level` `time-sensitive` when urgent | `kind: "notification"`, the notification's id, organization, app, category, link, unread count |
| A call, iOS with CallKit | `apns-push-type: voip` to the PushKit token, topic `<bundle id>.voip`, priority 10 | `kind: "call"` with `call: { id, state: "ringing", expiresAt, video, caller }` |
| A call, iOS without CallKit (mainland China) | An alert as above, `time-sensitive`: the device registered no PushKit token | The same |
| A call, Android | High-priority FCM data, an ordinary manufacturer notification or the deployment's authorized native-call adapter | The same |
| Stop ringing | Background APNs to the ordinary iOS token, supported Android data channels or the configured native-call adapter. Every active native client refreshes its own invitations and applies their expiry. | `call.state: "stopped"` with the original expiry when available |

The [native call contract](../../docs/protocols/rtc/README.md) specifies gateway configuration, its credential check, provider receipts, the client state machine and the four physical-device checks.

## Data

Migrations 130, 131, 229 and 828, in `platform/database/src/schema/notifications.ts`, for both databases.

| Table | Holds |
| --- | --- |
| `notifications` | One row per organization, person and key: the app, the category, title and body as JSON message references, link, resource, actor, urgency, the call, expiry, when, when read |
| `notification_preferences` | A person's choice per app: in the list, on phones |
| `notification_devices` | One row per organization, service and token: whose it is, the PushKit token, the app id, the app's client and grant, when revoked and by what |
| `notification_deliveries` | That one notification went to one device, with what the service said |
| `notification_notices` | An administrator's notice: who wrote it, for whom, where it shows, its words, how far its sending got and to how many |
| `notification_mail_state` | Per organization: when the workspace's own mail last left, and the last failure with what the server said |
| `notification_pending_mentions` | A mention held before its person is told (migration 828): one row per organization, person and key, with its author, the place, whether the person could read it, what is to be told as JSON, the ids of the event that made it, when it is due and when telling began. A row leaves when it is told or dropped |

The repository joins the transaction it is called in, as the outbox does, so a module's change and the notification about it are kept together.

## How it works

**Telling.** `notify` writes the rows, publishes `notifications.notification.created` about each recipient's inbox and queues `notifications.push.send`, all in one transaction, and reads nothing else. An app its person turned off for the list tells them nothing.

**Holding a mention** (MN1, [decision 0094](../../docs/decisions/0094-mentions-held-then-told-and-in-the-editors.md), points 2 and 3). What a mention's event would have told at once goes to `mentions.ts`. With the organization's `notifications.mention.delaySeconds` at 0 it is told at once, as before. Otherwise one row is kept per organization, person and key, unless that person was told under the key before or one is held already; a task `notifications.mention.tell` is queued for when the delay ends (queue `notifications.mentions`, eight attempts), and `notifications.mention.held` is published about the author's inbox, all in one transaction. Nothing of the delay is in a page or in the publishing module, so a closed tab neither loses nor hastens it, a program's mention is held like a person's, and a restart loses nothing: the row and the task are both stored.

When the task runs it marks the row as being told (`claimed_at`). From then on it cannot be taken back, and another attempt goes on where the first stopped. It then asks whether the person still belongs to the organization and, where they could read the place when they were mentioned, whether they still may (`Authorization.check` as that person, `read`): if not, the row is removed and `notifications.mention.dropped` says `access`. One who could not read it then is told only that they were mentioned, as before (PEO-005); a type of place nothing decides about keeps nobody from being told. Otherwise the stored request goes through `notify`, the row is removed and `notifications.mention.told` is published. `notify` keeps one notification per key, so an attempt after a failure tells nobody twice: a held mention is told exactly once.

A held mention is dropped before that by its author (`notifications.mention.undo`, reason `undone`), by the module's `<module>.mention.removed` for that person at that place (`removed`, or `deleted` where the event says the place is gone), and by `chat.message.removed` for everyone named in the message (`deleted`). Undo takes back the telling and changes no text: what an app does with the name is the app's. `notifications.mention.pending` lists the caller's own held mentions (also those an agent wrote for them, `author.for`) with the server's time, so that a page counts down by the server's clock.

**In no order, at least once.** Events are handed on as tasks, eight at a time, at least once and in no order, so a removal may be handled before its mention and a mention's event twice. A row therefore outlives its mention: `held`, then `told` or `dropped` with why, with `event_order`, the place in the outbox (`Events.position`) of the newest event applied to it. A mention's event that is not newer than what its row has seen changes nothing; neither does one older than the row kept for everyone at the place (a row for no person, left by a removal of the whole place). A removal that finds no row leaves one. So a cancellation handled before or with its mention wins, an event handed on again after an undo or a telling reopens nothing, and a name put in again later, a newer event, is held again. Telling is one claim that only a `held` row takes. Rows are swept a day after they ended, and a day after they were due where no worker ever told them, whenever a mention is held. If the directory or the authorization service cannot be asked when the delay ends, the task fails and is tried again: nobody is told on a guess. A type of place nothing decides about is told with a line in the log.

**Chat** (the owner, 2026-12-10; decision 0094, amendment). In Chat the message is delivered at once and only the mention's own alert is held. Where the organization holds mentions (`MENTION_DELAY`, the port Chat asks), Chat tells of the message by the conversation's own rules, as if nobody were named, with `chat.notification.created`, which is told at once here; it holds back its own marks of the mention and asks for the alert with `chat.alert.requested` per person named, for a name and for everyone alike. That request is held like any mention under the key of the message. When it is told, what the person was told of the message before is taken back first (`replaces`), so one entry names the message, now as a mention; and `notifications.mention.told`, which names the app, the resource and the anchor, tells Chat to raise its marks. What reached the person at once before this, and now waits: Chat's notification with the reason `mention` (`modules/chat/server/projection.ts`, the loop over the members), which carried the browser's notification (`modules/chat/client/Chat.tsx`, `notify`), the phone's push and the bell's entry (`sources.ts` here) and the entry in the person's agent's inbox (`modules/copilot/server/work.ts`, the subscription to `chat.notification.created`); the mention count of `chat.unread.get` and the Mentions view of `chat.mention.list` (`platform/database/src/schema/chat.ts`, `mentionsUser` and the unread counts). What still reaches them at once, by the owner's rule: the message in the conversation, its unread count, and a notification of it as a plain message where the conversation's rules give one.

**Reading.** `notifications.notification.list` renders each row for the caller as they are now: the message in their interface language, falling back to English message by message and never across scripts; a person by the name the directory gives them now; an instant in their time zone and format region, with the time in the zone it was planned in beside it when that reads differently (GLB-025, GLB-028). A change of language changes what the list says and sends nothing.

**Sending.** The task loads the notification, and stops when it was read, removed or has expired, when the organization turned push off, or when its person turned the app off for phones. It then asks who may be reached: a device is revoked there and then when its person no longer belongs to the organization, or when the app that registered it lost its grant (`Identity.delegation`). The text is rendered once for the recipient, and each device's provider is called. `sent` and `gone` are recorded per device; `gone` revokes the device; a busy service throws `RetryLater`, and the next attempt skips the devices already recorded.

**Mailing** (G7, GLB-025). A module that wants a notification in its recipients' mailboxes too sets `mail` on the request, with a calendar's iTIP object (`mail.calendar`) where it has one. `notify` then queues `notifications.mail.send` per recipient beside the push, in the same transaction, and only where something answers `OUTBOUND_MAIL`. The task writes the mail as the list renders the notification, for the recipient as they are when it runs: the subject is the title, the text the title, the body, the link after the workspace's address and a line saying why it came, all in their interface language with `language` set for Content-Language. It goes to the address the directory knows for them, once: it is recorded among the notification's deliveries under `mail`, so a retry sends nothing twice, and one taken back before it left, as an invitation to an event cancelled at once, is not sent. A relay that refuses is tried again later. One mail per recipient: grouping those who share a rendering would save little, and a recipient's language or zone may change before their mail leaves.

**Calls.** A ringing call is a notification with `call`. When ringing stops, the service removes the invitee’s entry under the same key, including one already marked as read, and queues `notifications.push.stop` for their devices. From `rtc.invitation.closed` a missed call is told, with when it rang.

**The page.** The bell is the `header` part of the app's manifest, drawn before the launcher in every header. It counts with `notifications.notification.count`, listens to the two notification events on the live channel, and shows a new one through the browser's `Notification` where the person turned that on. The switch is kept in the browser, since the permission is the browser's.

**Cards.** `notifications.attention.cardsEnabled`, the organization's and on unless changed, is read where the next card is chosen: off, `notifications.attention.nextcard` names no card and says `cardsOff`, whatever waits, and everything stays in the bell's list and count and on phones. Each person's own choice per kind is theirs as before (muting a kind keeps it from showing as a card), so the organization's switch and the person's choice are two things: the first decides whether cards exist, the second which of them a person wants.

**Settings.** `notifications.mention.delaySeconds` (5, at most 30: Gmail's default and longest for Undo Send, from blog.google, "How to undo send in Gmail for up to 30 seconds", and support.google.com/mail/answer/2645922; 0 tells at once) is the organization's. `notifications.push.enabled` and `notifications.retentionDays` (30, the number Microsoft publishes for the Teams activity feed) are the organization's to narrow; `notifications.push.ttlSeconds` (four weeks, FCM's default and maximum) is the deployment's. Each service's credentials are settings of type secret that the deployment sets by its variables and an organization may set for an app of its own. The services' addresses are the deployment's alone.

**The workspace's own mail** (K3, the owner's decision of 2026-11-25). The module `outbound` of this package provides `OUTBOUND_MAIL` (`server/outbound/`). It is a module of its own, not part of `notifications`, because of the order modules start in: identity and organization name the port as optional and so start after its provider, while `notifications` needs both (who is calling, who belongs where); a provider inside it would close a circle the host refuses. `outbound` needs only what the server binds (settings, tasks, this package's repository, secrets, events, audit). What it cannot read itself is registered with it while the others start (`OUTBOUND_MAIL.register`, as the directory's sources register): the organization module answers an organization's name and its verified domains, the first verified being the primary one; a module that runs the organization's own mail server offers it with its state, a way to submit and the DNS records it knows.

| File | Holds |
| --- | --- |
| `server/outbound/settings.ts` | `outbound.route` (`off`, `server`, `smtp`), `outbound.from.address`, `.name`, `outbound.smtp.host`, `.port` (587), `.security`, `.user`, `.password` (secret) |
| `server/outbound/sender.ts` | What `OUTBOUND_MAIL` runs: how a message would leave now and why not, the queue and task, the view Admin shows, the DNS records |
| `server/outbound/smtp.ts` | Submission to a relay (RFC 5321, 6409, 4954, 3207, 8314) on node:net and node:tls, and the message (RFC 5322, 2045 to 2047, 3834) |
| `server/outbound/index.ts` | The module, its two capabilities and their messages |

`send` refuses with `not_configured` where the organization chose nothing or something is missing (the relay's host or password, the server not ready, no sender address), and `ready` says the same beforehand. Otherwise it seals the subject, text and invitation among the secrets and queues `outbound.message.send` (queue `outbound.mail`, eight attempts, interactive). The task resolves the route again, hands the message over, records the outcome per organization (`notification_mail_state`), audits it, publishes `outbound.message.sent` or `.failed`, and forgets the sealed copy once it is sent or given up. A 4xx reply, a broken connection or a timeout is tried again later; a 5xx reply is final. A test message is tried once. The DNS records: SPF, DKIM and DMARC for the sender's domain; DMARC's value is Google's recommended first record (`p=none` with reports); SPF and DKIM are given where the route knows them (the organization's server), otherwise named with where the value comes from.

**Notices** (K3, the same decision). `notifications.notice.send` keeps the notice (`notification_notices`) and queues `notifications.notice.send` as the administrator who sent it, which reads the people through the directory's capabilities (`organization.member.list`, `organization.group.members`, `organization.organization.get`) with that administrator's sight and calls `notify` in batches of 200 under the key `notice:<id>`, so a retry tells nobody twice; a checkpoint counts how many were told. The text is a parameter of `notifications.notice.title` and `.body`, so the organization's name, the app (`notices`) and the mail's footer are in each reader's language while the administrator's words go as written. The channels: `bell` keeps it in the list; without it the notification is kept unlisted (`listed = 0`), only for push and mail; `push` follows the person's choice for the app; `mail` sets `NotificationRequest.mail`, so it leaves as other notification mail does.

## Requests (AP3)

The request service tells nobody itself: this module listens to it (`Requests.listen`, [`server/requests.ts`](server/requests.ts)) and turns each piece of news into one notification through its own service. The deciders in turn are told when a request is made and when it passes to them, with high urgency until their turn ends and by mail as well; whoever asked is told how it ended, with the reason of a decline. The link is the request's page (`/#/requests/<id>`), which asks to sign in first. The key holds the request and its stage, so a decider is told once per stage however often the service tells. The texts are this module's (`notifications.request.*`), since the request service has none, and the notifications are the app `requests` in a person's settings.

## Open

- **Whether a mention is also delivered as a message in Chat** (decision 0094, "Open"). Not built: after its delay a mention is told by the bell, the card where cards are on, phones, and in Chat by Chat's own marks. Asked of the owner.
- **Chat members who are told of nothing.** Someone who muted a conversation, or chose to be told of nothing there, has no alert to hold: the message counts as a mention for them at once, as before MN1, since nothing would ever raise it later. Whether their mark should wait as well is not asked yet.
- **A second mention at the same place.** One row is kept per organization, person and key, so while a mention of a person at a place is held, another author's mention of the same person at the same place is not held apart: it has no notice, and when the first is undone the person is not told of the second. It cannot happen in Chat (the place is the message, which has one author) or in To-dos (related members are a set). MN2 must give every mention in a document an anchor of its own, the field's or the comment's id, so that two authors never share a key; holding by author as well was set aside because the notification itself is one per person and key (PEO-006).
- **An author who leaves while a mention is held.** The person is still told, with the author named as they were. Not decided anywhere; taken as the reading that changes least.
- **A delay changed while mentions are held.** What is held keeps the due time it was given; the new delay holds for mentions made after the change. So after a change to 0, `notifications.mention.pending` may still list mentions for a moment while answering `delaySeconds: 0`.
- **Undo is for everything the notice shows.** In a conversation that is every held mention of that conversation; in To-dos every held mention in any to-do. One Undo per mention would need a notice per mention.
- **The organization's switch also hides P0 cards.** Decision 0094 did not ask for that; the switch is "whether cards are shown". Whether P0 should be exempt is for the owner.
- **A person's switch for cards.** Decision 0094 says a person chooses whether a mention also raises an attention card. What exists is a person's muted kinds in their attention preferences, which keep a kind from showing as a card; no switch named for mentions was added. The organization's switch is new with MN1.
- **Removing a mention after its person was told.** A removal changes nothing once the notification is kept: it stays in the list until read or removed, as before MN1. Chat's removal of a whole message still withdraws it.
- **The delay's most.** 30 seconds is Gmail's longest. An organization that wants longer has no way; whether it should is not asked yet.

- **Mail that belongs to no organization, settled by the owner on 2026-11-26.** A link to get back into an account, or to set up the first administrator, names no organization. It is to go through a route of the deployment's own, set by its operator in `WORKSPACE_` settings and used only for such mail; organizations' mail keeps each organization's route. Using the route of an organization the address belongs to was set aside: an account may belong to several or none, recovery must work when an organization's route is wrong, and the answer would tell a stranger which organization an address is in. Not built yet: until it is, such mail is not sent and identity answers `mail: false` (it asks `ready()`).
- **The organization's own mail server.** The Mail module registers its Stalwart through `OUTBOUND_MAIL.register` (E1; modules/mail/DESIGN.md, "Workspace mail through Stalwart"), with its host and DKIM keys; without Mail the route `server` says no app offers it. Where both are loaded, the last module to register wins: in a server for the tests the fixture's stand-in, which starts after Mail. Whether several modules may offer a server, and how an administrator would choose among them, is not settled.
- **Notices over MCP and flows.** The owner asked for notices on every channel, so `notifications.notice.*` are not marked administrative (which would keep them off MCP until an organization opens administration to apps, and off flows). They are refused to anyone who is not an owner or an administrator, and an app acts as one only with the `administer` scope.
- **A person turning notices off.** Notices are the app `notices` in a person's choices, like any app: turned off for the list, they tell that person nothing, by mail either. Google's announcements in its admin console cannot be turned off by their readers; whether they should here is for the owner.
- **A person's choice about mail.** Mail follows the list: an app turned off for the list sends no mail either, and an organization turns notification mail off with `notifications.mail.enabled`. A switch per app for mail, as Google Calendar's "Email" notifications have, would need a column beside `in_app` and `push`.

- **Group and agent mentions.** A mention of a group or of an agent is not told to anyone yet: the directory port answers who a person's groups are, not who is in a group. Taken as the reversible reading of PEO-006; to settle with PE1.
- **What a mention says.** The text names who mentioned the person and in what kind of place, not the document or the text around it: the event refers to its resource and carries no name, and reading one would need each resource type's own port. The link leads there.
- **Whether notifications can be turned off per organization.** The module is not `essential`, so an organization can turn it off like any service, and the port then tells nobody. Taken because Google lets an administrator turn a product's notifications off; calls would then ring only on open pages.
- **The app of `exchange` and `rtc`.** Mentions in documents' comments are filed under `office` and calls under `meet` in the settings, by a small table in `sources.ts`, until modules declare the app their events belong to.
- **Desktop notifications while the page has the focus.** They are shown whenever the browser allows them, as Gmail shows new mail; Google Chat holds them back while its window is in front.
