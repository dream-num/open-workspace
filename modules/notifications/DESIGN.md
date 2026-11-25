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
| `server/render.ts` | A message id with parameters into a sentence for one reader |
| `server/push/` | One provider per service, on Node's own `http2`, `fetch` and `crypto` |
| `server/capabilities.ts`, `settings.ts` | The capabilities and the settings |
| `server/messages.ts`, `messages.zh-CN.ts` | The texts of the notifications this module writes itself |
| `server/fixture.ts` | A module for the tests alone: a mention event of its own, the port, and the stand-in's addresses |
| `client/Bell.tsx`, `List.tsx`, `Notifications.tsx` | The bell and its panel, the list, the page with the settings |

## Contracts

In `platform/core/src/notification.ts`: `NotificationRequest` (what a module hands over), `NotificationView` (what a reader gets), `NotificationPreference`, `DeviceRegistration` and `DeviceView`, `PushPayload`, and the five events.

**Two ways in.** A module that only publishes what happened is listened to: any `<module>.mention.created` (PE1's `MentionCreated`: the mention with its resource and anchor, the author, whether the person could open the place), `chat.notification.created` (its subject is the person; `reason` is direct, mention, thread or all), and `rtc.invitation.offered`, `.answered` and `.closed`. The types are found among those the loaded modules declare, so a module that is not installed is not waited for. A module with more to say uses the port: it registers its texts once with `catalog(module, { "en-US": …, "zh-CN": … })` and calls `notify(context, request)`.

**Told once.** `key` is the business id of what happened. One notification is kept per organization, person and key, by a unique index, so a second delivery of an event, a retry, or two events about the same place tell nobody twice. For the listened events the key is made from the place, `place:<resource type>:<resource id>:<anchor kind>:<anchor id>`, so that Chat's notification of a message and a mention event of the same message are one.

**The push payload**, version 1. Every service carries the same object: under `ow` in an APNs payload, and as the JSON text of the `ow` entry of the other services' data. The title and the text are in the service's own fields, already in the person's language.

| Kind | Service request | Payload |
| --- | --- | --- |
| A notification, iOS | `apns-push-type: alert`, topic the bundle id, `aps.alert`, `badge`, `thread-id` the app, `interruption-level` `time-sensitive` when urgent | `kind: "notification"`, the notification's id, organization, app, category, link, unread count |
| A call, iOS with CallKit | `apns-push-type: voip` to the PushKit token, topic `<bundle id>.voip`, priority 10 | `kind: "call"` with `call: { id, state: "ringing", expiresAt, video, caller }` |
| A call, iOS without CallKit (mainland China) | An alert as above, `time-sensitive`: the device registered no PushKit token | The same |
| A call, Android | A data message at high priority that lives as long as it rings | The same |
| Stop ringing | VoIP to PushKit tokens, `background` to the others, a data message on Android | `call.state: "stopped"` |

## Data

Migration 130, in `platform/database/src/schema/notifications.ts`, for both databases.

| Table | Holds |
| --- | --- |
| `notifications` | One row per organization, person and key: the app, the category, title and body as JSON message references, link, resource, actor, urgency, the call, expiry, when, when read |
| `notification_preferences` | A person's choice per app: in the list, on phones |
| `notification_devices` | One row per organization, service and token: whose it is, the PushKit token, the app id, the app's client and grant, when revoked and by what |
| `notification_deliveries` | That one notification went to one device, with what the service said |

The repository joins the transaction it is called in, as the outbox does, so a module's change and the notification about it are kept together.

## How it works

**Telling.** `notify` writes the rows, publishes `notifications.notification.created` about each recipient's inbox and queues `notifications.push.send`, all in one transaction, and reads nothing else. An app its person turned off for the list tells them nothing.

**Reading.** `notifications.notification.list` renders each row for the caller as they are now: the message in their interface language, falling back to English message by message and never across scripts; a person by the name the directory gives them now; an instant in their time zone and format region, with the time in the zone it was planned in beside it when that reads differently (GLB-025, GLB-028). A change of language changes what the list says and sends nothing.

**Sending.** The task loads the notification, and stops when it was read, removed or has expired, when the organization turned push off, or when its person turned the app off for phones. It then asks who may be reached: a device is revoked there and then when its person no longer belongs to the organization, or when the app that registered it lost its grant (`Identity.delegation`). The text is rendered once for the recipient, and each device's provider is called. `sent` and `gone` are recorded per device; `gone` revokes the device; a busy service throws `RetryLater`, and the next attempt skips the devices already recorded.

**Mailing** (G7, GLB-025). A module that wants a notification in its recipients' mailboxes too sets `mail` on the request, with a calendar's iTIP object (`mail.calendar`) where it has one. `notify` then queues `notifications.mail.send` per recipient beside the push, in the same transaction, and only where something answers `OUTBOUND_MAIL`. The task writes the mail as the list renders the notification, for the recipient as they are when it runs: the subject is the title, the text the title, the body, the link after the workspace's address and a line saying why it came, all in their interface language with `language` set for Content-Language. It goes to the address the directory knows for them, once: it is recorded among the notification's deliveries under `mail`, so a retry sends nothing twice, and one taken back before it left, as an invitation to an event cancelled at once, is not sent. A relay that refuses is tried again later. One mail per recipient: grouping those who share a rendering would save little, and a recipient's language or zone may change before their mail leaves.

**Calls.** A ringing call is a notification with `call`. When ringing stops, the service removes the invitee’s entry under the same key, including one already marked as read, and queues `notifications.push.stop` for their devices. From `rtc.invitation.closed` a missed call is told, with when it rang.

**The page.** The bell is the `header` part of the app's manifest, drawn before the launcher in every header. It counts with `notifications.notification.count`, listens to the two notification events on the live channel, and shows a new one through the browser's `Notification` where the person turned that on. The switch is kept in the browser, since the permission is the browser's.

**Settings.** `notifications.push.enabled` and `notifications.retentionDays` (30, the number Microsoft publishes for the Teams activity feed) are the organization's to narrow; `notifications.push.ttlSeconds` (four weeks, FCM's default and maximum) is the deployment's. Each service's credentials are settings of type secret that the deployment sets by its variables and an organization may set for an app of its own. The services' addresses are the deployment's alone.

## Open

- **Who sends notification mail.** The port `OUTBOUND_MAIL` has no provider yet: neither the mail module nor a relay of the deployment answers it, so mail is queued nowhere and only the tests' outbox receives it. Which of the two sends the workspace's own mail, and from which address, is for the owner.
- **A person's choice about mail.** Mail follows the list: an app turned off for the list sends no mail either, and an organization turns notification mail off with `notifications.mail.enabled`. A switch per app for mail, as Google Calendar's "Email" notifications have, would need a column beside `in_app` and `push`.

- **Group and agent mentions.** A mention of a group or of an agent is not told to anyone yet: the directory port answers who a person's groups are, not who is in a group. Taken as the reversible reading of PEO-006; to settle with PE1.
- **What a mention says.** The text names who mentioned the person and in what kind of place, not the document or the text around it: the event refers to its resource and carries no name, and reading one would need each resource type's own port. The link leads there.
- **Whether notifications can be turned off per organization.** The module is not `essential`, so an organization can turn it off like any service, and the port then tells nobody. Taken because Google lets an administrator turn a product's notifications off; calls would then ring only on open pages.
- **The app of `exchange` and `rtc`.** Mentions in documents' comments are filed under `office` and calls under `meet` in the settings, by a small table in `sources.ts`, until modules declare the app their events belong to.
- **Desktop notifications while the page has the focus.** They are shown whenever the browser allows them, as Gmail shows new mail; Google Chat holds them back while its window is in front.
