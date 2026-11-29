# Transcription

Transcripts of recordings, through the speech model an administrator chooses, with speakers and revisions.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R6 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | A person with permission to derive from a finished recording can request a private transcript, find it by source revision, and read or seek its time anchors. If a camera or another source failed, intact microphone tracks remain available for transcription; the recording still shows which parts were lost. Readers can search the words in a selected revision and play a match. An editor can correct a passage and confirm or clear its speaker. A speech provider that distinguishes voices supplies microphone-local anonymous estimates. Meet shows them separately from a person an editor confirmed. Readers can reopen the original words or an attributed correction and hear the same microphone at the same time. People and programs with export permission can download the ready revision as WebVTT subtitles. A multilingual provider can return a separate language for each timed passage. The speech model must be enabled by the organization. |

Selecting Transcription installs Recording and AI models. The transcript belongs to the recording it derives from and has its own permissions.

## Verify the private speech queue

Install the [optional speech service](../../services/speech/README.md) and its English model with the upstream test WAVs. With FFmpeg, ffprobe and the disposable PostgreSQL fixture available, set `WORKSPACE_SPEECH_MODEL_DIRECTORY` to the model folder and run `node --test --test-concurrency=1 tests/verification/meet/native-speech.mts`.

The test records the two public samples into one 48.7-second Opus microphone object, creates a private model connection, and submits the ordinary transcription command as the recording owner. On SQLite and PostgreSQL the native model returned four intervals. The stored transcript aligned the later passage at 32.999 seconds on the meeting timeline. An authorized program read the same intervals and another person could not open the transcript. For the multilingual drill, point the same directory setting at the multilingual weights and their upstream test WAVs. Set `WORKSPACE_SPEECH_CHINESE_SAMPLE` to the [public Mandarin recording](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/test_wavs/zh.wav) (SHA-256 `b77f1794fe374a0ba1ee1dc458bfaf9349496cbbfc32780c50ba3c5a7ad8e373`). The same test joins an English passage and this recording into a 15.599-second Opus microphone track. On both databases it returned English at 1.000 seconds and Mandarin at 11.024 seconds on the meeting timeline, with `mul` on the transcript. The drill repeats the two passages with 25 minutes between their starts. The resulting 1,505.599-second recording returned exactly two passages on both databases, with Mandarin at 1,501.024 seconds on the meeting timeline. The intervening silence exercises late time anchors; the fixture contains only two spoken passages. These samples qualify language detection and time alignment. They do not measure word error rate on customer meetings.
