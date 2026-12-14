# Meeting minutes design

Selecting Meeting minutes installs Transcription and AI models. Minutes refer to the transcript as evidence.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

A summary belongs to the person who requested it and cites one immutable transcript revision. Generating or opening it requires current access to the transcript and its underlying recording. The minutes worker uses the requester's retained task identity and resource grant. It verifies the source before each candidate text provider receives the passages, then before storing the result. The model receives segment IDs, text and detected languages. When the original recording retained a business zone, its local civil date, zone and the task’s formatting locale accompany the passages. It has no tools to send messages, assign tasks or create calendar events.

Each model-proposed topic, decision, disagreement or action draft must identify at least one existing segment. The server resolves recording times and revision from the transcript itself. An unknown segment makes the job fail without publishing a partial draft. Text and guessed identities or dates never become confirmed task assignments. Repeating a request for the same person and transcript revision reuses its result. The public task output and events carry references only. A worker interrupted after a provider reply and before the database commit may call the provider again on recovery.

Editing a point requires current edit access and the caller’s expected draft revision. The write checks the transcript, recording and draft in the same transaction. It retains the original segment citations and records the editor and time. Two editors starting from one revision get one successful write and one conflict. Reading Markdown requires current export access and current source access. Model and human text is escaped as literal Markdown, alongside the original transcript revision, segment ID and recording intervals.

A suggested deadline must quote words from one of the action’s cited segments. Exact ISO dates, localized relative-day names and English “by Friday” expressions have deterministic civil-date interpretations. Unsupported expressions remain quotations. A capture with no business zone cannot supply a relative calendar date. The requesting user’s time zone never substitutes for the source. A program or person can explicitly set or clear the due date and a current organization member on the action. Changing an action in minutes grants no access and queues no work.

Office uses the authorized Markdown export to create a pageless Univer Smart Doc. Its Summary groups supported topics, decisions and disagreements. Next steps contains supported actions and their confirmed owners or dates. Empty minutes say that the transcript had no supported points. Both forms keep the exact cited time intervals. Meeting text stays literal when Office imports it.

Existing drafts use their exact readable transcript revision for citations, playback, export and editing. After a passage is corrected, the current revision can generate a new private draft. Earlier drafts and their native Docs keep their original IDs, citations and edits. The worker verifies its input is still current before sending or storing a newly generated result.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).

## Personal meeting flows

The two Discover templates create disabled drafts. A person can enable either in their own session. The first uses the ready transcript ID and revision to request cited minutes. The second uses a ready summary ID and revision to create a Doc, then hands that particular file ID to `minutes.summary.notify`. These are ordinary flow steps with their own durable results. If the inbox is unavailable after the Doc has been saved, resuming the run repeats just the delivery. A separately delivered copy of the business event reuses the saved summary, the Doc and its edits, and the same notification.

Delivery reads the finished summary, the caller's ownership, the underlying transcript and recording, and the personal Doc receipt under the same transaction as the notification. Only the summary owner receives it. The notice contains a localized generic title and an optional authorized workspace Doc link. The recipient's ordinary inbox and device preferences also apply. Starting transcription and delivering a message to a shared Chat conversation are separate choices.

## Private notes requested while recording

The organizer identifies one call and its active recording. Recording checks the selected ID and capture state in the same transaction that queues the organizer’s waiting task and publishes the request. A later recording in the same call has a different ID. The task retains the original requester’s grant and survives leaving the call.

Recording completion wakes the request once the authoritative recording revision is available. Each continuation checks the current organizer, then calls the ordinary authorized transcript, summary or document operation. Before generating minutes the worker checkpoints the transcript revision. A retry finds any existing draft for that revision, including after a person corrects the transcript. A summary changed by a person is kept at its edited revision. The private Doc operation reuses its saved link. These operations use the existing task, outbox, transcript and summary stores on both databases.

## Repeated and ambiguous points (MA2, AGH-114, AGH-146)

Minutes discard a repeated model point only if its kind, trimmed title, set of cited passage IDs and quoted owner and deadline all match. All remaining citations go through the transcript revision check. Agenda confirmation, acceptance, owner and deadline transfer by title only when the title identifies one action on each side. The organizer can still assign or correct an ambiguous item.

Action identity follows the evidence group and slot. Each regeneration indexes the history by evidence and label, reserves exact matches first and reuses unmatched active slots for edits. Retired slots remain reserved. [Tests](server/action-todos.test.ts) cover omissions, repeated labels and reordering.

## Incremental live drafts (MA2, AGH-114)

When a host asks for a draft, the model uses the interactive retry window. Automatic jobs and recording summaries keep the batch window. A long provider cooldown can therefore send the host's request to an authorized fallback while the primary rests.

Each nonempty live draft stores a private count and SHA-256 digest in its existing JSON record. The digest covers the transcript, appointment, owner and ordered passage data including attribution and time. Only a longer transcript with the same prefix and a ready draft from that owner reuses prior points. Citations advance to the new revision, prior decisions are not proposed twice, and only new passages may be cited by the new model response. An empty model response keeps the last validated checkpoint so the next request includes the uncovered section. Older records without a checkpoint, reattributions and corrections use the full transcript. This produces chronological section notes. A later reversal does not silently remove the original decision. The [local drill](../../tests/perf/meet-secretary.md) checks model inputs and earlier drafts through the API.
