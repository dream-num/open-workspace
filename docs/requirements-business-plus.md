# Google Workspace Business Plus parity

This supplement defines how a release measures its coverage of Google Workspace Business Plus. The product packages implement the individual features. BP0 establishes the baseline against which they report.

| Id | Priority | Requirement |
| --- | --- | --- |
| BPP-001 | P0 | Maintain one row per included feature in the [Business edition comparison](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions), supplemented by product help for features the comparison only names. Record the official source, the workspace part, the capability ids and the browser test that exercises the feature as available. Record any missing evidence. |
| BPP-002 | P0 | Record each row as `done`, `partial`, `missing`, or `out of scope`. Completion means every row is done or has an owner-approved exclusion with a reason and a decision link. Domain, tier, scale and entitlement restrictions belong with the feature. |
| BPP-003 | P0 | Run the parity evidence check in `pnpm check`. A completed row must identify registered capabilities and an actual end-to-end scenario. A stale or absent reference fails verification. |

The owner accepts AI parity by the outcome available with a company-selected model. Record vendor-specific differences with the feature and verify the user workflow. [Owner decision](https://github.com/dream-num/open-workspace/issues/525#issuecomment-7235518878)

## Acceptance

- **BPT-01** A maintainer can trace a feature from the Google source through its OWS implementation to a named browser test. Partial coverage describes the remaining behavior.
- **BPT-02** Removing or misspelling a completed feature's capability or browser scenario fails the check, including when its test file still exists.
- **BPT-03** A proposed exclusion remains outstanding until the owner records the reason and approval. The report distinguishes completion of the inventory from completion of the product.


## Calendar appointment bookings

| Scenario | Acceptance |
| --- | --- |
| APT-01 | An organizer creates, changes, publishes and withdraws a schedule through the Calendar interface and its HTTP and MCP capabilities. Each change checks the version. |
| APT-02 | An unsigned visitor sees bookable starts on a chosen date in their own zone. The organizer's local hours, duration, lead time, advance days, buffers, busy events and daily limit apply across clock changes. Public availability discloses only the published page and its available intervals. |
| APT-03 | Of two visitors attempting mutually conflicting appointments only one succeeds. The visitor approves the displayed schedule version. A stale, uncommitted request needs a fresh selection. Repeating an accepted request preserves its event, meeting and mail delivery after a schedule edit. Withdrawing a schedule or adding a conflicting commitment excludes its affected slots. Both database engines exercise these cases. |
| APT-04 | The organizer opens the confirmed event and its meeting. The guest receives the confirmation from the configured organization mail system in a real isolated mailbox. Their private link manages only that booking. |

[Package and acceptance](https://github.com/dream-num/open-workspace/issues/599) · [Google Calendar appointment schedules](https://support.google.com/calendar/answer/10729749?hl=en)


## Generated presentations, documents and spoken documents

What Gemini makes in Slides and Docs, with the model a company chose: a presentation or a document from instructions, single slides, wording, illustrations, and a document or a deck read aloud. BP19 builds it. Each piece is a capability a program can call, since the Workspace Agent later presents and narrates a file in a meeting with the same pieces.

| Id | Priority | Requirement |
| --- | --- | --- |
| GEN-001 | P0 | A person asks for a presentation in their own words and may name source files. The answer is an outline: a title, and for each slide a title and what it says. The person changes, adds, removes and reorders its slides, or asks for it again. Nothing is created before they approve it. |
| GEN-002 | P0 | An approved outline becomes a deck with one slide per step, each with its text and speaker notes: a new presentation, or slides added to the open one at its saved revision. |
| GEN-003 | P0 | A person asks for one new slide, or for a change to the slide they selected, in their own words. The proposal shows the slide's title, text and notes before anything changes. |
| GEN-004 | P0 | Rewording a slide's text keeps its text styles and its place as before, and gains two results: paragraphs turned into bullets, and a second version placed below the original instead of over it. |
| GEN-005 | P0 | A person asks for a document in their own words and may name source files. The proposal is shown as headings and paragraphs and is inserted where they accept it. |
| GEN-006 | P0 | A person names a sample document they may read. The proposal follows its structure of headings and its tone. The sample is changed by nothing. |
| GEN-007 | P0 | A document is read aloud section by section through a use of the kind `speech`. The work waits in a queue on the worker. The audio is kept as a file beside the document, played in the page, and says which revision it reads; after an edit it says it is out of date. |
| GEN-008 | P0 | A deck has a narration script per slide: the speaker notes, or a script written from the slide where it has none. Each slide's script has its audio. A program reads the scripts and the audio by slide. |
| GEN-009 | P0 | A person describes a picture and receives an illustration for a slide or an image for a document through a use of the kind `image`. They see it before it is inserted. |
| GEN-010 | P0 | The models module serves image generation as a kind of its own: an administrator chooses its model per use, a call waits its turn on the connection's queue, and each image is recorded as usage. |
| GEN-011 | P0 | Every generation is a proposal a person reviews and accepts. An accepted proposal is one change at the revision it was made for, which the editor's history takes back. A proposal for an older revision is refused and asks for a new one. An agent's change follows "Agent changes need review" (AGP-050 to AGP-053). |
| GEN-012 | P0 | A source is read as the caller. A file the caller may not read is refused by the id they gave, without its name, before any model is called, and access is checked again when the call's turn comes. |
| GEN-013 | P0 | Each allowance Google lists for these features is an organization setting with Google's number as its default. It is held against the usage the models module records, and a person who reaches it is told which allowance, its number and when it starts again. |
| GEN-014 | P0 | Each action is a capability over HTTP, MCP, the command line and flows, and each change is a declared event. |
| GEN-015 | P1 | What the installed Univer SDK cannot do is shown disabled with the reason. |

| Scenario | Acceptance |
| --- | --- |
| GEN-AT-01 | An administrator chooses an image model for a use of the kind `image`. A call answers one image and records it as usage. A connection that cannot draw is refused with the reason, and a model that fails gives way to the use's next. |
| GEN-AT-02 | Ada asks for five slides on a subject from a document she may read. The outline has five steps. Naming a file she may not read is refused, and no model is called. |
| GEN-AT-03 | Ada renames a step, removes one and approves. The deck has the remaining slides in order, each with speaker notes. It is one revision of the presentation. |
| GEN-AT-04 | Ada asks for one slide after the current one and for a change to the selected slide. Each proposal is applied only on her click, at the saved revision; a later edit asks for a new proposal. |
| GEN-AT-05 | A selected text box of two paragraphs becomes two bullets, and a second version is inserted below the original, which keeps its words. |
| GEN-AT-06 | Ada asks for a document from instructions and a source. The proposal's headings and paragraphs are inserted on her click, as one change. |
| GEN-AT-07 | With a sample document, the proposal has the sample's headings in its order. Without read access to the sample the request is refused. |
| GEN-AT-08 | Ada asks for the spoken version of a document with three sections. A queued task makes it, an audio file appears beside the document and plays in the page. After an edit the page says the audio is out of date. |
| GEN-AT-09 | A deck where one of three slides has no notes answers three scripts, the missing one written from its slide, and the audio of each. |
| GEN-AT-10 | Ada describes a picture in Slides and in Docs. The image is shown, and inserted on her click. |
| GEN-AT-11 | With an allowance of one, the second request of the month is refused with the allowance's name, its number and the day it starts again, in the page and over HTTP and MCP. |
| GEN-AT-12 | In a document whose agent changes need review, an agent's generated slides go to its worktree and the main document is unchanged. |

The scenarios run against a stand-in model, speech engine and image engine, on SQLite and PostgreSQL, over HTTP and MCP; those a person sees also run in the browser. Not in this package: video, avatars and music.

[Create a presentation](https://support.google.com/docs/answer/17111393) · [Draft or modify slides](https://support.google.com/docs/answer/16961475) · [Create a document](https://support.google.com/docs/answer/15541387) · [Match a document's style](https://support.google.com/docs/answer/15541879) · [Audio from a document](https://support.google.com/docs/answer/16386234)
