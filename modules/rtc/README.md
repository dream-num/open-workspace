# Calls

Voice and video calls that Chat and Meet share: calls, their participants and devices, admission, signaling and the media service they reach.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R2, R3, R8 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | RTC stores calls, invitations, participants, device sessions, where a call's media is and the media objects of its devices on SQLite and PostgreSQL. An app supplies its current admission rules through `CALLS`. `RTC_PERMISSIONS` issues one-use grants bound to the actor, call, endpoint session and current policy and media revisions. Where a deployment has a media service (`rtc.mediaUrl`, `rtc.mediaSecret`), a join places the call's room there and answers a grant; a device negotiates its media over the signaling WebSocket, and the call's rules reach media that is flowing. The project's own media service is [`services/media`](../../services/media/README.md). The default client's media device is mediasoup-client, in [Meet's page](../meet/DESIGN.md#how-it-works): it sends a microphone, a camera and a screen and receives the others'. Its browser tests with real media are written and have not run yet, so no browser is known to have exchanged media with the service. R8 makes calls a part of the platform: `rtc.provider` names the provider and what it declares (the workspace's own protocols, media in a service of its own, no interoperation); `rtc.service.get` tells everyone whether a call joined now carries media and why not, and `rtc.deployment.check` tells administrators whether the media service answers, with the grant key, the media's region and STUN and TURN, on Admin › Apps › Calls; `rtc.mediaRegion` holds the media to the organization's residency policy at every join; the calls port refuses starting and joining where the organization turned calls off and says so to Meet's capabilities; `rtc.screenSharing` is the organization's default for new calls. |

Chat and Meet can share this service. Selecting Meet installs Calls. Selecting Chat alone keeps text chat independent of the call service.
