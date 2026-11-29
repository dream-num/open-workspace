# Recording implementation plan

| Package | Deliverable |
| --- | --- |
| R1 | Registered feature and public contracts; RAT-36 covers its install combinations |
| R5 | Recorder, private artifacts and playback: in progress, built; [`apps/api/src/recording.test.ts`](../../apps/api/src/recording.test.ts) (RAT-19 to RAT-22, both databases), [`server/service.test.ts`](server/service.test.ts) (RAT-18), [`services/recorder/recorder.test.ts`](../../services/recorder/recorder.test.ts); [`tests/recording.spec.ts`](../../tests/recording.spec.ts) written, not run. Recordings in Drive, as Google Meet files them: [`apps/api/src/recording-drive.test.ts`](../../apps/api/src/recording-drive.test.ts) (both databases, HTTP and MCP), [`server/drive.test.ts`](server/drive.test.ts); [`tests/recording-drive.spec.ts`](../../tests/recording-drive.spec.ts) written, not run. Attached to the meeting's Calendar event: [`apps/api/src/recording-calendar.test.ts`](../../apps/api/src/recording-calendar.test.ts) (both databases, HTTP and MCP), [`modules/calendar/server/attachments.test.ts`](../calendar/server/attachments.test.ts); [`tests/recording-drive.spec.ts`](../../tests/recording-drive.spec.ts) written, not run. Refused where the region policy forbids the recorder or the store: [`apps/api/src/recording-region.test.ts`](../../apps/api/src/recording-region.test.ts) (both databases, HTTP and MCP). Asking for access waits for Drive's access requests (P1) |

In the [native recording scenario](../../tests/meeting-organizer-transcript.spec.ts), three desktop Chrome sessions join one scheduled meeting. One co-host starts the capture and another stops it. On SQLite and PostgreSQL, both play the resulting audio in Drive, while only the organizer opens its private transcript. The speech fixture receives the digest of the stored microphone audio.

R6 can read an intact, continuous microphone from a partial recording when its stored duration matches the original interval. A gap or missing microphone never shifts words onto another part of the meeting.

RAT-36 covers installation with and without this feature. See the [requirements and acceptance scenarios](../../docs/requirements-rtc-meet.md).
