---
name: admin-notifications
description: Setting up notifications for an organization - push to phones through Apple's service, Firebase Cloud Messaging and the phone makers' own (Huawei, Honor, Xiaomi, OPPO, vivo) with the keys each needs, notification mail, how long notifications are kept, testing, and administrators' notices. For an administrator's agent; read it before changing a notifications setting. The workspace's own outgoing mail is the skill admin-workspace-mail.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Notifications and push to phones

Open Workspace {{version}}. Use this when people's phones get no notifications, when the organization's mobile apps are set up, or when an administrator wants to change what reaches people by mail or how long their notifications are kept. Every notification shows in the person's list behind the bell; besides, it goes to their phones through each phone's push service, and by mail where the app asks for it. A push service sends only for the organization's own mobile app, with the keys that app's developer account issued: each service's keys are settings of the organization, in Admin › Apps › Notifications. Sending notices to people is Admin › Directory › Notices.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:notifications.status.get`: which push services the organization can send through now, whether it sends to phones at all, and the version of the push payload.
- `capability:admin.setting.list` with scope `organization` for every `notifications.` setting: its value, its version; a key only as set or not.
- Ask which mobile apps the organization ships, and on which phones its people are: iOS needs Apple's service; Android needs Firebase Cloud Messaging, or the phone maker's service where Google's is not available, as on phones sold in mainland China.

## Steps

1. **What reaches people.** `setting:notifications.push.enabled` (off, nothing goes to phones; the list stays), `setting:notifications.mail.enabled` (off, notifications that apps send by mail, such as calendar invitations, stay in the list and on phones), `setting:notifications.retentionDays` (30 days in a person's list). Mail also needs the workspace's own mail set up: skill `admin-workspace-mail`.
   - **Attention pacing and P0 guardrails.** Configure `setting:notifications.attention.p0DailyCap` (default 5 per person per day before excess P0 popups are suppressed and a tuning alert is raised), `setting:notifications.attention.p0EscalationMinutes` (default 30 minutes before an unhandled P0 re-pushes to phones and escalates to the calendar delegate), `setting:notifications.attention.cardCollapseSeconds` (default 30 seconds before an untouched P1/P2 bottom-right card collapses into the bell), and per-kind priority/escalation rules with `setting:notifications.attention.kindOverrides`. List every module-declared attention kind with `capability:notifications.attention.kinds`, inspect aggregate-only department and kind metrics (minimum group size enforced) with `capability:notifications.attention.metrics`, review P0 cap breach alerts with `capability:notifications.attention.capalerts`, acknowledge addressed alerts with `capability:notifications.attention.capalert.ack`, and run an immediate escalation and snooze sweep with `capability:notifications.attention.sweep`.
   - **Mentions and cards.** A mention is told to the person named only after `setting:notifications.mention.delaySeconds` (5 seconds unless changed, 0 to 30; 0 tells at once): until then whoever made it sees a notice with Undo and can take it back, and removing the mention cancels it. A longer delay gives more time to undo and tells people later. `setting:notifications.attention.cardsEnabled` (on unless changed) decides whether anything may show as a card at the bottom right of the page: off, nothing does for anyone in the organization, and everything is still in the bell and on phones. Say which of the two you change and for whom before you change it. What a person's own held mentions are is `capability:notifications.mention.pending`, and taking one back is `capability:notifications.mention.undo`: both are the author's own, and neither shows an administrator anybody else's.
2. **Apple (iOS)**: `setting:notifications.apns.keyId` (the 10-character id of the .p8 key) and `setting:notifications.apns.teamId` (the Apple developer team's id) are not secrets and can be set with `capability:admin.setting.change`. The key itself, `setting:notifications.apns.key`, is: the administrator pastes the content of the .p8 file into **APNs key**. Calls need it to allow VoIP pushes.
3. **Firebase Cloud Messaging (Android)**: `setting:notifications.fcm.serviceAccount`, the JSON key file of a service account of the app's Firebase project allowed to send messages. A secret: the administrator pastes it into **FCM service account**.
4. **The phone makers' services**, each only where the organization's Android app is registered there:
   - Huawei: `setting:notifications.huawei.appId`, and `setting:notifications.huawei.appSecret` into **Huawei app secret**.
   - Honor: `setting:notifications.honor.appId` and `setting:notifications.honor.clientId`, and `setting:notifications.honor.clientSecret` into **Honor client secret**.
   - Xiaomi: `setting:notifications.xiaomi.appSecret` into **Xiaomi app secret**.
   - OPPO: `setting:notifications.oppo.appKey`, and `setting:notifications.oppo.masterSecret` into **OPPO master secret**.
   - vivo: `setting:notifications.vivo.appId` and `setting:notifications.vivo.appKey`, and `setting:notifications.vivo.appSecret` into **vivo app secret**.
   Set the ids yourself, if the administrator gives them; every secret is typed into Admin by them. Go on when the list says it is set.
5. **The deployment's addresses** of each service (`setting:notifications.apns.endpoint`, `setting:notifications.apns.sandboxEndpoint`, `setting:notifications.fcm.endpoint`, `setting:notifications.fcm.tokenEndpoint`, `setting:notifications.huawei.endpoint`, `setting:notifications.huawei.tokenEndpoint`, `setting:notifications.honor.endpoint`, `setting:notifications.honor.tokenEndpoint`, `setting:notifications.xiaomi.endpoint`, `setting:notifications.oppo.endpoint`, `setting:notifications.vivo.endpoint`) and how long a push service keeps an undelivered push (`setting:notifications.push.ttlSeconds`, four weeks) are the deployment's. Change them only to reach the services through a relay of the deployment's own.
6. **Test**: `capability:notifications.notification.test` sends the caller a test notification, to their list and to every phone they registered. Ask the administrator to have their phone at hand.

## Outside the workspace

The keys come from the developer accounts of the organization's mobile apps, which the administrator or the app's developer holds:

- Apple: in the Apple developer account, a key for the Apple Push Notifications service, downloaded once as a .p8 file, with its key id; the team id is the account's.
- Google: in the Firebase project of the Android app, a service account's JSON key allowed to send messages.
- Huawei AppGallery Connect, Honor's, Xiaomi's, OPPO's and vivo's developer sites: the app's ids and secrets for their push service, as each site names them.

You cannot see these consoles, and the keys never come to you.

## Verify

In **Admin → Apps → Mobile push**, start with the ordinary credentials for the installed app. A manufacturer-approved native call channel can use a deployment-controlled gateway. The deployment URL is `setting:notifications.oemCalls.endpoint`; the organization's write-only bearer credential is `setting:notifications.oemCalls.token`. **Check call gateway** runs `capability:notifications.gateway.check` as an administrator and checks authenticated protocol support without ringing any phone. Enable `setting:notifications.oemCalls.enabled` when ready. Confirm actual calls with the intended phone and region, including answer on another device and caller cancellation.

- `capability:notifications.status.get` lists credential and gateway configuration. Supply the notification ID returned by the account's test to read each device's worker receipt. A provider accepting it still requires the phone check below.
- After the test: the notification in `capability:notifications.notification.list`, and on the administrator's phone, which only they see. Ask, and say if nobody confirmed it.
- `capability:notifications.device.list` shows the caller's registered phones and whether one was revoked, and by what.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A service is missing from `capability:notifications.status.get` | One of its ids or its secret is not set |
| The test is in the list but not on the phone | Push is off for the organization, the phone registered with a service that is not set up, the person turned push off for that app (`capability:notifications.preference.get`), or the key is another app's or revoked: the administrator makes a new one and pastes it again |
| A phone is revoked | Its push service said the token is no longer valid, its app's grant was taken back, or its person left: the app registers again when opened |
| A setting is refused as the deployment's | It is an address or the push lifetime: only the server's administrator changes it |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

- A setting changed with no `value` gives up the organization's own; a secret given up is forgotten. `capability:admin.setting.history` has the value before.
- Turning `setting:notifications.push.enabled` off stops all pushes at once and keeps the keys.
- Notices sent (`capability:notifications.notice.send`) cannot be taken back: ask before sending one, and say to whom it goes.
