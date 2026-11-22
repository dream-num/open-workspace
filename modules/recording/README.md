# Recording

Recordings of calls and meetings: separate tracks on one timeline, kept in private storage and authorized on their own.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R5 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | `recording.permission.check` checks the signed-in actor’s rights on a call or artifact. The deployment controls whether hosts may record and can set retention in days. Organizations may narrow both settings. |

Selecting Recording installs Calls. Call participation and permission to access the resulting recording are separate.
