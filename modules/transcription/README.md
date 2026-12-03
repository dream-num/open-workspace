# Transcription

Transcripts of recordings, through the speech model an administrator chooses, with speakers and revisions.

Technical design and package boundaries are in [DESIGN.md](DESIGN.md). Delivery steps are in [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R6 |
| Requirements | [RTC-001 and RTC-060](../../docs/requirements-rtc-meet.md) |
| Today | A person with permission to derive from a finished recording can request a private transcript, find it by source revision, and read or seek its time anchors. If a camera or another source failed, intact microphone tracks remain available for transcription; the recording still shows which parts were lost. Readers can search the words in a selected revision and play a match. An editor can correct a passage and confirm or clear its speaker. A speech provider that distinguishes voices supplies microphone-local anonymous estimates. Meet shows them separately from a person an editor confirmed. Readers can reopen the original words or an attributed correction and hear the same microphone at the same time. People and programs with export permission can download the ready revision as WebVTT subtitles. A multilingual provider can return a separate language for each timed passage. The reader preserves explicit overlap, inaudible and uncertain-speaker marks alongside their original intervals. The speech model must be enabled by the organization. |

Selecting Transcription installs Recording and AI models. The transcript belongs to the recording it derives from and has its own permissions.

An administrator can choose a speech model, enable meeting transcription in Admin, and set `recording.transcription` to `ready` or `ready-or-partial`. Finishing an eligible recording requests a private transcript for the registered meeting organizer, including when two different co-hosts start and stop capture. The organizer must still belong to the organization and have permission to derive a transcript from the recording when it is processed. With Drive installed, processing uses the revision filed in the organizer's Drive. Without Drive, the recording stays with its starter and an organizer needs existing permission on that recording. The recorder and other participants receive no additional access. When the queue was full at the start, the saved recording shows that status and an authorized person can use Generate transcript.

For uninterrupted parts of one microphone the worker can use the recorder’s verified, playable joined object. Its duration must match the full span, fit the thirty-minute decoded limit of the installed speech service, and its size must fit the existing 25 MB provider limit. Gaps, mute changes, interruptions, epoch changes and missing parts keep separate source submissions. If an older worker already committed a part, its successor resumes the same plan. The worker checks current access before each read, provider transfer and progress update. Completed segments survive a worker retry. A passage time opens its original audio object at the corresponding offset within that segment. Anonymous voice estimates apply to one submitted object. Earlier recordings with only a joined file continue to use their available continuous audio. A discarded segment cannot be reconstructed from its timestamps.

In the long-audio qualification, FFmpeg encoded two English reference utterances with silence between them, then produced four independently playable Opus objects at the recorder’s default ten-minute boundary. SQLite and PostgreSQL each submitted the exact four object digests to the installed private Sherpa recognizer. Its four passages covered 30 minutes 26.749 seconds of source audio, with the later utterance at 30 minutes 11.020 seconds on the meeting timeline. The two silent middle files produced zero passages. The signed recorder integration separately exercises an actual missing interval and a provider retry after the first completed part.

A passage can include `evidence.model`, a list of reported `marks`, and the Whisper verbose segment fields `avg_logprob` (average token log probability) and `no_speech_prob` (probability of no speech). The reader shows each value in its original units. A high no-speech probability alone adds no inaudibility mark. An explicitly inaudible passage without words retains its playable interval and has an `[inaudible]` subtitle cue. Human edits preserve the recognition evidence on the original interval. Previously stored passages remain readable with the evidence retained in that revision.

## Verify the private speech queue

Install the [optional speech service](../../services/speech/README.md) and its English model with the upstream test WAVs. With FFmpeg, ffprobe and the disposable PostgreSQL fixture available, set `WORKSPACE_SPEECH_MODEL_DIRECTORY` to the model folder and run `node --test --test-concurrency=1 tests/verification/meet/native-speech.mts`.

The test records the two public samples into one 48.7-second Opus microphone object, creates a private model connection, and submits the ordinary transcription command as the recording owner. On SQLite and PostgreSQL the native model returned four intervals. The stored transcript aligned the later passage at 32.999 seconds on the meeting timeline. An authorized program read the same intervals and another person could not open the transcript. For the multilingual drill, point the same directory setting at the multilingual weights and their upstream test WAVs. Set `WORKSPACE_SPEECH_CHINESE_SAMPLE` to the [public Mandarin recording](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/test_wavs/zh.wav) (SHA-256 `b77f1794fe374a0ba1ee1dc458bfaf9349496cbbfc32780c50ba3c5a7ad8e373`). The same test joins an English passage and this recording into a 15.599-second Opus microphone track. On both databases it returned English at 1.000 seconds and Mandarin at 11.024 seconds on the meeting timeline, with `mul` on the transcript. The drill repeats the two passages with 25 minutes between their starts. The resulting 1,505.599-second recording returned exactly two passages on both databases, with Mandarin at 1,501.024 seconds on the meeting timeline. The intervening silence exercises late time anchors; the fixture contains only two spoken passages. These samples qualify language detection and time alignment. They do not measure word error rate on customer meetings.

The [native recording qualification](../../tests/verification/meet/native-speech.mts) uses the public English Whisper sample beginning “after early nightfall”. A packet-preserving recorder cut through “nightfall” at 1.27 seconds produced “night.” and “At all” from two independent recognizer requests. With the recorder's bounded joined object, the same private model returned “nightfall” once, in a passage crossing the cut at 2.287 seconds on the recording timeline on SQLite and PostgreSQL.

### One bilingual conversation with human reference annotations

The 2026-12-02 qualification used 39.340 seconds from a single spontaneous Mandarin–English conversation. Holy Lovenia and colleagues released the recordings and human ELAN transcripts as [ASCEND](https://aclanthology.org/2022.lrec-1.788/). The [dataset revision](https://huggingface.co/datasets/CAiRE/ASCEND/tree/737e9800ae31be9932ba8464c80366559bd28424) is licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). The local adaptation places 21 speaker excerpts at their original times on one mono track, preserving pauses and overlapping speech with equal gain. It covers session 1 from 6.960 to 46.300 seconds, annotations L3816–L3852, test rows 0–7 and train rows 1587–1599. The source is a conversation about studies. The [weekly-report fixture](../../tests/support/weekly-report-meeting.ts) separately tests named and unassigned business actions. Only preparation code, fixture hashes and aggregate measurements are in this repository.

Run `python tests/verification/meet/prepare-ascend.py /path/outside/checkout` with network access to Hugging Face. It verifies the selected source revision, a digest of the reconstructed WAV and a digest of the complete reference. Then set `WORKSPACE_SPEECH_CONVERSATION` to that directory and `WORKSPACE_SPEECH_MODEL_DIRECTORY` to the multilingual Whisper tiny installation with both [speaker models](../../services/speech/README.md). Run `node --test --test-concurrency=1 tests/verification/meet/native-speech.mts`. Repeat with `WORKSPACE_DATABASE=postgres` to qualify PostgreSQL. The natural conversation mode uses the recording owner's ordinary transcription command, the private CPU service, and an authorized program's MCP read. It also tests duplicate requests and excludes another member. The local source material retains the original attribution and ShareAlike terms if distributed.

| Measure on this sample | SQLite and PostgreSQL |
| --- | --- |
| English word edits / reference words | 33 / 38 (86.8%) |
| Han-character edits / reference characters | 41 / 66 (62.1%) |
| Mixed-token edits / reference units | 74 / 104 (71.2%) |
| Output passages / manually annotated turns | 11 / 21 |
| Two human voices, matched anonymous output labels | 2 |
| Single-speaker time, correct / wrong / without an output label | 8.29 s / 0.00 s / 21.19 s of 29.48 s |
| Time explicitly marked uncertain within single-speaker speech | 12.86 s |
| Reference overlap covered by an overlap-marked passage | 1.28 s of 1.28 s |
| Overlap-marked passage time outside reference overlap | 14.72 s |

The scorer lowercases NFKC text, drops punctuation and the unknown-token marker, and counts one unit per Han character or Latin word/number. The per-language scores compare the corresponding units across the whole mixed conversation. The mixed score retains their original order. The reference uses annotation order for simultaneous speech. Every 10 ms of the reference is scored at its midpoint. The best one-to-one mapping between anonymous labels and the two human voices is used only for evaluation. Any missing, ambiguous or multiply labelled interval is counted as unlabelled. The service reports uncertainty and overlap for whole output passages. The high error counts and coarse overlap coverage on this short sample warrant checking important wording and the speaker against the original recording. The sample establishes neither a workplace accuracy target nor a real person's identity.

### Choosing a multilingual model

In **Admin › Apps › AI models**, add the local speech service or a compatible API connection, test it, select an advertised model for meeting transcription and save the feature setting. Transcribe a recording you own in Meet to exercise audio submission, passage timestamps and source access. The connection test lists models. A transcription tests the audio endpoint. The private adapter accepts 25 MiB per request. The recorder and queue can send eligible parts of a larger meeting independently and resume an interrupted job. The [speech service installation](../../services/speech/README.md) lists offline assets and per-request limits.

On 2026-12-03 the same 39.340-second annotated ASCEND recording, two CPU threads, private speaker models and queue above produced these results on both database engines. Decode times include speaker processing and are not deployment guarantees.

| Measure | Multilingual Tiny | Multilingual Base |
| --- | ---: | ---: |
| English word errors / 38 | 33 | 24 |
| Han character errors / 66 | 41 | 47 |
| Mixed errors / 104 | 74 | 70 |
| Correctly attributed single-speaker time / 29.48 s | 8.29 s | 9.96 s |
| Recognition on SQLite / PostgreSQL | 9.524 s / 10.805 s | 11.366 s / 13.009 s |

A separate synthetic business check sent four short WAVs using the same authenticated transcription API with automatic language selection. Both models recovered Bob, the weekly report, Friday, USD 15,000 and a request to prepare minutes with no named assignee. Base recovered noon in Mandarin. Tiny's time was incorrect. These isolated, clean voices cannot quantify performance on a full bilingual meeting.

For continuous speech, the [four-person AMI Meeting Corpus](https://groups.inf.ed.ac.uk/ami/corpus/) recording IS1009d was tested with the same queue. Use the [pinned mixed-headset WAV](https://huggingface.co/datasets/FluidInference/ami-corpus-mirror/resolve/722d8891643e1e4dc62cfd0d198fa05a1646c3cc/sdm/IS1009d.Mix-Headset.wav) under the [AMI license](https://groups.inf.ed.ac.uk/ami/corpus/license.shtml). Set `WORKSPACE_SPEECH_LONG_MEETING` to the downloaded file and leave `WORKSPACE_SPEECH_CONVERSATION` unset. Run the native test command above. It verifies the SHA-256 and four independently playable Opus parts. The 32 min 24.534 s source yielded 107, 174, 177 and 38 passages with Tiny on SQLite, and 92, 165, 163 and 42 with Base on PostgreSQL. The end-to-end queue and readback took 93.357 s and 168.835 s respectively. Both located the final passage beyond minute 32. This test checks continuity, access and timing. The AMI run did not score words or speakers.

### Speech across request boundaries

A continuous recording that exceeds one request can be submitted as overlapping private microphone windows. Each window retains its position on the original recording’s playback clock. The worker commits each completed window. After an interruption it resumes with the first unfinished window. The [recorder tests](../../services/recorder/recorder.test.ts) cover byte limits, cleanup and preservation of the original. The [queue tests](../../apps/api/src/transcription-queue.test.ts) exercise deliberate retry, current source permissions and partial progress on SQLite and PostgreSQL with a controlled provider.

The worker uses a shared pause or a unique, time-overlapping matching phrase to join two provider results. It keeps repeated phrases at distinct times. When continuous speech yields incompatible hypotheses, the job reports the issue and retains its committed passages. After the administrator selects a provider that can establish the boundary, **Admin › Reporting › Tasks › Try again** resumes the same task with its original recording permissions. Earlier recordings without a verified window set continue to use their available original parts. An oversized original with no eligible parts still requires a supported provider input.

## Recording queue recovery

The recording owner can submit a source revision on an API-only node. A separate worker checks the current model and recording permissions before it sends audio. `workspace.task.get` returns the queued position, the reason for a wait and its next permitted attempt. A provider outage leaves the recording queued for recovery. Its model’s rate limit is shared across workers and survives a restart.

Run `node --experimental-strip-types --test --test-concurrency=1 apps/api/src/transcription-queue.test.ts` with both database adapters available. The RAT-37 fixture switches between two loopback speech endpoints classified as external and private, returns five HTTP 503s, checks the circuit, and advances the queue clock past its one-minute cooldown. A real five-second HTTP Retry-After survives a fresh worker process for both the waiting recording and a new submission.

RAT-38 queues 20 distinct 20-minute Opus recordings before a second organization's short recording. It fills the first organization's 50 pending slots and checks that the next request is refused before creating an artifact. The short recording completes while the first long input is still being processed. In one local run, the time from observed source readiness to the first worker lease had a P95 of 4,871 ms on SQLite and 5,822 ms on PostgreSQL for the 50 long inputs. The single short input took 3,104 ms and 3,636 ms, respectively. These figures include the deliberately deferred worker startup and a controlled provider.

RAT-39 cancels a queued request through MCP, then restarts the separate worker with SIGTERM and zero drain grace after the first microphone checkpoint. Only the interrupted, uncommitted microphone is attempted again. The following recordings begin in order, the cancelled request makes no call, and each completed source emits one ready event and retains its original artifact identity.
