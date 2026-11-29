# Transcription design

Selecting Transcription installs Recording and AI models. The transcript belongs to the recording it derives from and has its own permissions.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

The worker uses the organization's selected `transcription.speech` model. The private transcript belongs to the person who requested it. Each read also checks the source recording. The worker retains the W14 task's actor and grant and validates the exact recording revision before protected bytes are opened and again inside each model slot. A checkpoint contains the completed microphone IDs; private speech stays in the transcript table. After an interrupted provider response the unfinished track may be sent again. A saved track is never appended twice.

A microphone must be complete and continuous, and its Ogg/Opus object must match its recorded digest and byte length. The first valid packet anchors the returned provider times; the endpoint is a microphone, without asserting a person's identity. Silent audio may have zero segments. If there is speech with no usable segment timestamps, no invented timestamps are saved. This implementation supports one microphone object up to 25 MB per request, the hosted endpoint's [speech input limit](https://developers.openai.com/api/docs/guides/speech-to-text).

The `transcription.transcript.export` query takes the transcript ID and expected revision. It checks export permission on the transcript and current read access to its recording, then renders the ready revision as [WebVTT](https://www.w3.org/TR/webvtt1/). Every cue carries its escaped segment ID, original millisecond interval, microphone label and literal speech. An overlap stays on both tracks and silence yields only the WebVTT header. Export does not call a model or retain a task result.

A finished recognition is the original readable revision. The editor supplies that revision, a stable passage ID and the fields to change to `transcription.transcript.edit`. An explicit speaker selection identifies a current organization member. Clearing it restores unknown attribution. The recording endpoint, interval and language are immutable for every correction. Editor permission, recording access, directory membership, expected revision and the history append share one transaction. A private history row holds only the affected passage's previous words and attribution. Reading an exact revision reconstructs those changes up to the head observed for that read. Both resources must remain readable for any version. Corrections make no model request.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).
