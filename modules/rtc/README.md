# Calls

Voice and video calls that Chat and Meet share: calls, their participants and devices, admission, signaling and the media service they reach.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R2 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | RTC registers `RTC_PERMISSIONS` and deployment settings for TURN, media and join grants. Device sessions use one-time grants bound to the workspace, actor, call, participant, endpoint and current policy and media revisions. |

Chat and Meet can share this service. Selecting Meet installs Calls. Selecting Chat alone keeps text chat independent of the call service.
