# Recording implementation plan

| Package | Deliverable |
| --- | --- |
| R1 | Registered feature and public contracts; RAT-36 covers its install combinations |
| R5 | Recorder, private artifacts and playback: in progress, built; [`apps/api/src/recording.test.ts`](../../apps/api/src/recording.test.ts) (RAT-19 to RAT-22, both databases), [`server/service.test.ts`](server/service.test.ts) (RAT-18), [`services/recorder/recorder.test.ts`](../../services/recorder/recorder.test.ts); [`tests/recording.spec.ts`](../../tests/recording.spec.ts) written, not run. Recordings in Drive, as Google Meet files them: [`apps/api/src/recording-drive.test.ts`](../../apps/api/src/recording-drive.test.ts) (both databases, HTTP and MCP), [`server/drive.test.ts`](server/drive.test.ts); [`tests/recording-drive.spec.ts`](../../tests/recording-drive.spec.ts) written, not run. Asking for access waits for Drive's access requests (P1) |

RAT-36 covers installation with and without this feature. See the [requirements and acceptance scenarios](../../docs/requirements-rtc-meet.md).
