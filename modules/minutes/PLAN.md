# Meeting minutes implementation plan

| Package | Deliverable |
| --- | --- |
| R1 | Registered feature and public contracts; RAT-36 covers its install combinations |
| R7 | Private, structured minutes and playback of verified citations work through the recording reader. Each point supports revision-checked edits and the draft can be exported as Markdown or copied into a private editable Smart Doc with the same headings, recording times and citations. Cited relative deadlines use the retained recording zone, and an editor can confirm or clear the action’s date and owner. Opening an older transcript also opens the minutes and native Doc bound to that version. Generating from a correction makes a separate private draft. RAT-27 covers an explicitly enabled transcript-to-minutes flow and a separately enabled minutes-to-Doc and notification flow on both databases, including resuming the last step and keeping an edited Doc. |

L3 adds the separate, opt-in meeting-action Flow, owner matching against cited speech, and a two-way link between authorized minutes and Tasks. See the [Tasks plan](../todos/PLAN.md).

KAT-07 exercises meeting minutes as a Knowledge source. The organizer can correct an action owner, withdraw access and open the recording through a revision-bound citation.

RAT-36 covers installation with and without this feature. See the [requirements and acceptance scenarios](../../docs/requirements-rtc-meet.md).

Organization-controlled meeting minutes use the organizer’s retained grant for the model and private Smart Doc. The recording, speech and minutes queues can complete in separate worker processes.

The in-call request uses the existing recording, transcript and minutes operations. The native desktop qualification covers a co-host starting recording, the organizer requesting notes and leaving, and a second co-host stopping recording.
