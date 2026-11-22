# 0049 Notifications: kept as what happened and rendered per reader, told once by a business key, pushed by providers of the workspace's own

Date: 2026-11-22. Status: accepted with K3, for the owner to confirm on its pull request.

## Context

Work package K3 gives the workspace a notifications module: a notification for each recipient in their language and time zone, kept in the workspace, shown in the page, and sent to phones through APNs and FCM, with VoIP pushes for calls on iOS and the phone makers' services where Google's messaging is missing (GLB-025, PEO-006, RTC-056; [design/clients.md](../design/clients.md), section 2; decisions [0013](0013-clients.md) and [0015](0015-calls-meetings-and-minutes.md)). Its brief settles what it must do. These choices had alternatives:

- **What is stored.** A rendered sentence per recipient, written when the thing happens, or what happened, rendered when it is read and when it is sent.
- **How modules reach it.** Only by events it listens to, only by a call, or both; and what makes two tellings of one thing one.
- **How the push services are spoken to.** Their SDKs (`firebase-admin`, an APNs library, each phone maker's own), or requests written here.
- **Whose the credentials are.** The deployment's alone, or also an organization's.
- **When a device stops being reached.** Only when its person removes it, or also with the app that registered it.

## Decision

1. **A notification is kept as a message id with typed parameters, and rendered for whoever reads it.** The sending module registers its texts by language; a person is a parameter by id, an instant a parameter with the zone it was planned in. The list is rendered when it is asked for, a push when it is sent, each for its reader as they are then. A stored sentence would be in the language its reader had on the day, and wrong after a rename (GLB-025 asks for content that can be rendered again).
2. **Two ways in, one key.** A module that publishes `<module>.mention.created`, and Chat and calls with their own events, are listened to by declared type; any module may also call the `NOTIFICATIONS` port. Every request has a business key, and one notification is kept per organization, person and key by a unique index. For listened events the key names the place, not the event, so the same message told by two events is told once (PEO-006).
3. **The port reads nothing of another module**, and the repository joins the caller's transaction as the outbox does: a notification is kept with the change it tells of, or not at all. Whether a recipient still belongs, and which of their devices are still theirs, is asked when the push is sent.
4. **Push providers written on Node's own `http2`, `fetch` and `crypto`**, one small file per service: APNs with a provider token signed by the team's key, FCM's HTTP v1 API with a service account's assertion, and the server APIs of Huawei, Honor, Xiaomi, OPPO and vivo. No dependency is added. The SDKs would bring seven packages to pin, license and keep, for one request each.
5. **Credentials are settings of type secret, the deployment's by its variables and an organization's own where it sets them**; the services' addresses are the deployment's alone, so that nobody below it can make the server call elsewhere. The tests point the providers at a stand-in through a fixture that exists only in a server run for them.
6. **A device belongs to its person and to the grant of the app that registered it.** It gets nothing once its person removes it, the grant is taken back (K1), the person leaves the organization, or its service says the token is gone; each is recorded and told as `notifications.device.revoked`. A token registered again by someone else is theirs from then on.
7. **Which service carries a call is the device's own registration.** An iPhone that may use CallKit registers its PushKit token beside its device token and is rung by a VoIP push; one that may not, as in mainland China, registers none and is told by a time-sensitive alert. An Android phone registers with FCM, or with its maker's service where Google's is missing. The server keeps no table of regions.

## Consequences

- A text is the sending module's: a notification whose message no catalog holds is refused where it is sent, never shown broken.
- A change of language or zone changes what the list says and sends nothing; what was sent to a phone stays as it was sent.
- The five phone makers' providers are written from the published server APIs and run against the stand-in only. Each needs one run against the real service, with the accounts [preparation.md](../preparation.md) lists, before the Android app ships where Google's messaging is missing.
- The notifications module names the organization, identity, authorization and localization services as optional, so none of those four can ask it for anything without a circle; a module that provides one of them tells people by an event instead.
- Mail as a third channel (G7) renders from the same rows.
