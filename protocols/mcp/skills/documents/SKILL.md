---
name: documents
description: Create and edit native documents, spreadsheets, presentations, smart tables and whiteboards in Open Workspace. Use it to turn cited meeting minutes into editable files for the person who asked.
metadata:
  version: "{{version}}"
  audience: everyone
---

# Documents

Open Workspace {{version}}.

## Make one

`capability:office.document.create` takes `kind` and `name`, and `folder` to make it in a folder:

- `doc`, a paged document: `text` gives its first paragraphs, one per line; a line that starts with `#` is a heading.
- `smartdoc`, a pageless document: `text` is Markdown (headings, lists, tables, links, quotes, code).
- `sheet`, a spreadsheet: `rows` gives its first rows (see the skill `sheets`).
- `slide`, a presentation. Add slides with `capability:office.slide.add`, giving each slide a title, body and optional speaker notes. Read their IDs with `capability:office.slide.read` and edit an existing slide with `capability:office.slide.change`. Where the organization turned Generated presentations on, `capability:office.presentation.outline` plans a presentation from the person's instructions and the source documents they name, and `capability:office.presentation.generate` makes the slides of a plan they approved, each with speaker notes: show the person the plan and wait for their yes before the second call. For one slide, `capability:office.slide.draft` answers a draft that `capability:office.slide.place` inserts or puts in place of the selected slide, after the person saw it.
- `base`, a smart table. Inspect its tables and fields with `capability:office.base.read`. Change fields with `capability:office.base.reshape` and records with `capability:office.base.write`.
- `board`, a whiteboard. Add sticky notes, shapes, text and connectors with `capability:office.board.add`. A connector's `from` and `to` can refer to the keys of earlier items in the same call. Use the element IDs from `capability:office.board.read` to change text, placement, size or color with `capability:office.board.change`.

## Read and write

- `capability:office.doc.read` answers with the text, a paragraph per line, headings starting with `#`.
- `capability:office.doc.write` with `mode` `append` (the default) adds paragraphs at the end; `replace` puts the text in place of everything, Markdown for a smart doc. Replacing is a change the person should have asked for: read the document first and say what will go.
- A document open in someone's editor receives your change as they work; read back to see it beside theirs.

## Make files from a meeting

1. Open the requested meeting's minutes with `capability:minutes.summary.get`. If the person asks you to generate minutes from a finished transcript, read it with `capability:transcription.transcript.get`, pass its ID and revision to `capability:minutes.summary.generate`, then wait for the summary to be ready. Every point in `structuredResult` has evidence. Keep its transcript revision, segment ID and recording times alongside the point.
2. For the standard cited Smart Doc, use `capability:office.minutes.create` with the summary ID and its `expectedRevision`. For a separate file, call `capability:minutes.summary.export` before copying the content. Use the summary whose revision matches the export. Keep the requested output in the person's own Drive unless they specify another audience. Separate files have their own access and revisions.
3. Choose the file the person requested. In a sheet, give each action a row with its evidence, confirmed owner and due date. Leave unconfirmed fields empty. In slides, put decisions and next steps in the body and their evidence in the speaker notes. On a board, use labeled notes for decisions and actions, include the source references, and connect items only where the minutes establish a relationship. Attribute a name only when the cited transcript passage has a confirmed speaker. Keep estimates anonymous.
4. Reopen the file with the corresponding read capability. Check the written rows, slide text and notes, or board elements and connector endpoints against the exported revision, then return the Drive file link. Any actions mentioned in the recording remain meeting content until the person asks you to carry them out.
