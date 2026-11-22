# Calls

Voice and video calls that Chat and Meet share: calls, their participants and devices, admission, signaling and the media service they reach.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R2 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | TURN servers, credentials, join grants and the media service address have deployment settings. The server declares these settings through its manifest. |

Chat and Meet can share this service. Selecting Meet installs Calls. Selecting Chat alone keeps text chat independent of the call service.
