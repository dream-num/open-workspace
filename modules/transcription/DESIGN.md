# Transcription design

Selecting Transcription installs Recording and AI models. The transcript belongs to the recording it derives from and has its own permissions.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

The worker uses the organization's selected `transcription.speech` model. The private transcript belongs to the person who requested it. Each read also checks the source recording. The worker retains the W14 task's actor and grant and validates the exact recording revision before protected bytes are opened and again inside each model slot. A checkpoint contains the completed microphone IDs; private speech stays in the transcript table. After an interrupted provider response the unfinished track may be sent again. A saved track is never appended twice.

A partial recording can retain an intact microphone even when its camera failed. A microphone must be complete and continuous, and its Ogg/Opus object must match its recorded digest and byte length. The first valid packet anchors the returned provider times; the endpoint is a microphone, without asserting a person's identity. Silent audio may have zero segments. If there is speech with no usable segment timestamps, no invented timestamps are saved. This implementation supports one microphone object up to 25 MB per request, the hosted endpoint's [speech input limit](https://developers.openai.com/api/docs/guides/speech-to-text).

The `transcription.transcript.export` query takes the transcript ID and expected revision. It checks export permission on the transcript and current read access to its recording, then renders the ready revision as [WebVTT](https://www.w3.org/TR/webvtt1/). Every cue carries its escaped segment ID, original millisecond interval, microphone label and literal speech. An overlap stays on both tracks and silence yields only the WebVTT header. Export does not call a model or retain a task result.

A finished recognition is the original readable revision. The editor supplies that revision, a stable passage ID and the fields to change to `transcription.transcript.edit`. An explicit speaker selection identifies a current organization member. Clearing it restores unknown attribution. The recording endpoint, interval and language are immutable for every correction. Editor permission, recording access, directory membership, expected revision and the history append share one transaction. A private history row holds only the affected passage's previous words and attribution. Reading an exact revision reconstructs those changes up to the head observed for that read. Both resources must remain readable for any version. Corrections make no model request.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).

`transcription.transcript.search` searches the words of an exact ready revision through the normal authorized reader. Each result retains its source microphone, time interval and attribution. A continuation belongs to the same workspace, transcript, revision and normalized query. Pages contain 20 passages by default and at most 50. Long scans yield to other requests and recheck access before returning. Private passages are tokenized per request.

The recording model adapter numbers distinct provider speaker labels in order of first appearance within each microphone. It accepts a label only on the matching normalized time interval and words. The API and the page carry the anonymous estimate beside the device. Correcting or clearing a confirmed workspace member preserves the estimate and the original source.

When a worker processes stored audio, a provider’s HTTP 429 releases its slot. Models tries the other permitted connections before recording the time the task may return. Each model retains its longest known provider deadline in the deployment database. Freshly admitted recordings, including those on a replacement worker, consult the same deadline. Explicitly retryable provider outages allow the transcription job to wait past its usual attempt limit. Authorization refusals and cancelled requests keep their ordinary terminal behavior. API-only nodes enforce availability and policy when admitting the durable job; actual provider invocation still requires a worker.

## Live meeting notes (MA2, AGH-114)

The recognizer keeps final captions only when their utterance began within the current note-taking interval. A repeated final for the same segment and text is ignored before delivery. The transcript writer orders appends and stops by workspace and call within one process. Optimistic revisions still protect against other workers. An exhausted retry reports a conflict to the caller.

Each appointment uses the first retained interval as its time origin. A later interval keeps the gap during which notes were off. A stop carries its event time on both live delivery and outbox replay. A stop older than the latest passage cannot finalize the reopened transcript. The [local meeting soak](../../tests/perf/meet-secretary.mts) checks the resulting timeline, speaker attribution and read permissions.

On resume, the private transcript JSON retains the previous section's revision range, end time, language and passage count. Older rows need no conversion. Only completed ranges are readable. After checking the caller's access, the reader reverses human corrections in the existing journal and restricts the result to the selected section. Appends create no correction entries. The last stop still rejects stale captions while the next section is running.
