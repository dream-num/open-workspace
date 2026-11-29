# Transcription

Transcripts of recordings, through the speech model an administrator chooses, with speakers and revisions.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R6 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | A person with permission to derive from a finished recording can request a private transcript, find it by source revision, and read or seek its time anchors. Readers can search the words in a selected revision and play a match. An editor can correct a passage and confirm or clear its speaker. Readers can reopen the original words or an attributed correction and hear the same microphone at the same time. People and programs with export permission can download the ready revision as WebVTT subtitles. The speech model must be enabled by the organization. |

Selecting Transcription installs Recording and AI models. The transcript belongs to the recording it derives from and has its own permissions.

## Verify the private speech queue

Install the [optional speech service](../../services/speech/README.md) and its English model with the upstream test WAVs. With FFmpeg, ffprobe and the disposable PostgreSQL fixture available, set `WORKSPACE_SPEECH_MODEL_DIRECTORY` to the model folder and run `node --test --test-concurrency=1 tests/verification/meet/native-speech.mts`.

The test records the two public samples into one 48.7-second Opus microphone object, creates a private model connection, and submits the ordinary transcription command as the recording owner. On SQLite and PostgreSQL the native model returned four intervals. The stored transcript aligned the later passage at 32.999 seconds on the meeting timeline. An authorized program read the same intervals and another person could not open the transcript. The deployment still needs separate qualification for different models, languages and mixed speakers.
