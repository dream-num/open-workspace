# Transcription implementation plan

| Package | Deliverable |
| --- | --- |
| R1 | Registered feature and public contracts; RAT-36 covers its install combinations |
| R6 | The source-checked queue, private timestamped reader and WebVTT export run on SQLite and PostgreSQL. Revision-checked proofreading and human correction of a speaker preserve original microphone intervals and earlier speech. Paginated passage search rechecks both the source and transcript and supports historical words and timestamps. The installed private Sherpa English model handled a 48.7-second stored Opus microphone across two recognition windows on both databases. The private multilingual model kept English and Mandarin on their respective passages in a single microphone track on both databases. The optional private speaker models and the installed meeting queue retained four anonymous voices on a 56.861-second four-speaker recording. Two ambiguous passages remained unattributed. Quality across representative meetings, separating simultaneous words and recordings beyond the local model’s supported request duration remain open. |

RAT-37 through RAT-39 cover provider switching, service recovery, fair admission, pending limits, cancellation and restarting a standalone worker on both database engines. The [queue qualification](README.md#recording-queue-recovery) records the conditions.

RAT-36 covers installation with and without this feature. See the [requirements and acceptance scenarios](../../docs/requirements-rtc-meet.md).
