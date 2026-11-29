# Transcription implementation plan

| Package | Deliverable |
| --- | --- |
| R1 | Registered feature and public contracts; RAT-36 covers its install combinations |
| R6 | The source-checked queue, private timestamped reader and WebVTT export run on SQLite and PostgreSQL. Revision-checked proofreading and human correction of a speaker preserve original microphone intervals and earlier speech. Paginated passage search rechecks both the source and transcript and supports historical words and timestamps. The installed private Sherpa English model handled a 48.7-second stored Opus microphone across two recognition windows on both databases. The private multilingual model kept English and Mandarin on their respective passages in a single microphone track on both databases. The optional private speaker models and the installed meeting queue retained four anonymous voices on a 56.861-second four-speaker recording. Two ambiguous passages remained unattributed. Four verified Opus parts spanning 30 minutes 26.749 seconds yielded four English passages, with the late utterance at 30 minutes 11.020 seconds on both stores. Unsplit legacy objects above the provider’s per-request limit, recognition quality across representative meetings and separating simultaneous words remain open. |

RAT-37 through RAT-39 cover provider switching, service recovery, fair admission, pending limits, cancellation and restarting a standalone worker on both database engines. The [queue qualification](README.md#recording-queue-recovery) records the conditions.

RAT-36 covers installation with and without this feature. See the [requirements and acceptance scenarios](../../docs/requirements-rtc-meet.md).


RTC-048 automatic transcription is exercised through recording start/stop, a signed recorder response with a 120 ms Opus sample, and the ordinary model endpoint on SQLite and PostgreSQL. The [recording integration](../../apps/api/src/recording.test.ts) uses three different people to organize, start and stop a real Meet call. It checks the filed Drive revision, private HTTP/MCP readback, one submission after redelivery, and the original recording's permissions on installations without Drive. An independent source grant permits a later manual request. Removing the organizer's membership or the original same-person program grant at provider admission yields zero audio submissions.
