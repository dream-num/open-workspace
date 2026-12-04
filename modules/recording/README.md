# Recording

Recordings of calls and meetings: separate tracks on one timeline, kept in private storage and authorized on their own.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R5, MA8 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | `recording.permission.check` checks the signed-in actor's rights on a call or artifact; the deployment controls whether hosts may record and can set retention in days, which organizations may narrow. R5: a host records a call through the optional recorder, `services/recorder` or any recorder that speaks its protocol (`recording.recorderUrl`). Each person's audio, and in `tracks` mode each camera and screen, is a separate track that reaches the recorder through an exit of the media service to an allowed address, resumed only once the recorder is ready; joins, leaves, mutes, new media epochs and cut segments are marks on one timeline. Stopping puts the recording in the recording queue, which copies and checks its files into the workspace's store and makes it `ready`, `partial` or `failed`. Its owner plays, exports, shares and deletes it; every read and range is authorized again. Everyone in a recorded call sees it, in Meet and through `recording.call.get`. With Drive installed it then goes where Google Meet puts it: a file in the meeting organizer's My Drive, in Meet Recordings, owned by the organizer, shared as viewers with the invited members of the organization when it started within the meeting's scheduled time, kept by its starter as an editor, and governed by its Drive file from then on; the owner and the starter are told, and Meet opens it from Drive (migration 222). With Calendar installed too, it is attached to the organizer's Calendar events that hold the meeting and were on when it started, where their guests see it and open it as Drive lets them. A signed-in colleague with the file link can ask its owner for access. Approval allows playback. Revoking the grant blocks later reads at the same playback address. With the region module installed, a recording is refused, with the reason and audited, where the organization's policy does not allow the recorder's region (`recording.recorderRegion`) or this deployment's store. A [three-person desktop Chrome meeting](../../tests/meeting-organizer-transcript.spec.ts) exercises the native media service and the packaged FFmpeg recorder on SQLite and PostgreSQL. Both co-hosts can play the recording. Only the organizer can open the automatic transcript. A host can include cameras and presentations. Meet and Drive select the participant source for playback and download. Restarted receivers deliver surviving verified segments as partial recordings. An expired finalization permission leaves a failed result. |

When an administrator enables **Automatically record meetings** and recording is allowed, the first host or co-host to join Meet with working media starts microphone, camera and screen tracks. Stopping it keeps it stopped across later joins. Other call origins keep their existing recording controls.

Selecting Recording installs Calls. Call participation and permission to access the resulting recording are separate.

### Historical microphone recordings

Request a transcript from the original Meet or Drive recording. A complete older Opus microphone exceeding 25 MB or 30 minutes is prepared by the configured private recorder in the existing speech task. A missing, changed or interrupted original reports the source problem. Playback, sharing and evidence links keep the original file and revision. [Recorder protocol](../../services/recorder/README.md#long-microphone-transcription)
