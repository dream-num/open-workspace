# Recording

Recordings of calls and meetings: separate tracks on one timeline, kept in private storage and authorized on their own.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R5 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | `recording.permission.check` checks the signed-in actor's rights on a call or artifact; the deployment controls whether hosts may record and can set retention in days, which organizations may narrow. R5: a host records a call through the optional recorder, `services/recorder` or any recorder that speaks its protocol (`recording.recorderUrl`). Each person's audio, and in `tracks` mode each camera and screen, is a separate track that reaches the recorder through an exit of the media service to an allowed address, resumed only once the recorder is ready; joins, leaves, mutes, new media epochs and cut segments are marks on one timeline. Stopping puts the recording in the recording queue, which copies and checks its files into the workspace's store and makes it `ready`, `partial` or `failed`. Its owner plays, exports, shares and deletes it; every read and range is authorized again. Everyone in a recorded call sees it, in Meet and through `recording.call.get`. Tested against stand-ins of the media service and the recorder on both databases; the recorder's own test uses FFmpeg on real RTP; no browser has recorded a real call yet. |

Selecting Recording installs Calls. Call participation and permission to access the resulting recording are separate.
