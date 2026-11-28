# Meeting minutes design

Selecting Meeting minutes installs Transcription and AI models. Minutes refer to the transcript as evidence.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

A summary belongs to the person who requested it and cites one immutable transcript revision. Generating or opening it requires current access to the transcript and its underlying recording. The minutes worker uses the requester's retained task identity and resource grant. It verifies the source before each candidate text provider receives the passages, then before storing the result. The model receives segment IDs, text and detected languages. It has no tools to send messages, assign tasks or create calendar events.

Each model-proposed topic, decision, disagreement or action draft must identify at least one existing segment. The server resolves recording times and revision from the transcript itself. An unknown segment makes the job fail without publishing a partial draft. Text and guessed identities or dates never become confirmed task assignments. Repeating a request for the same person and transcript revision reuses its result. The public task output and events carry references only. A worker interrupted after a provider reply and before the database commit may call the provider again on recovery.

Editing a point requires current edit access and the caller’s expected draft revision. The write checks the transcript, recording and draft in the same transaction. It retains the original segment citations and records the editor and time. Two editors starting from one revision get one successful write and one conflict. Reading Markdown requires current export access and current source access. Model and human text is escaped as literal Markdown, alongside the original transcript revision, segment ID and recording intervals.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).
