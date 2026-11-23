# Calls

Voice and video calls that Chat and Meet share: calls, their participants and devices, admission, signaling and the media service they reach.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R2 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | RTC stores calls, invitations, participants and device sessions on SQLite and PostgreSQL. An app supplies its current admission rules through `CALLS`. `RTC_PERMISSIONS` issues one-use grants bound to the actor, call, endpoint session and current policy and media revisions. |

Chat and Meet can share this service. Selecting Meet installs Calls. Selecting Chat alone keeps text chat independent of the call service.
