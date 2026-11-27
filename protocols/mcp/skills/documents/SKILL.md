---
name: documents
description: Making documents and changing their text in Open Workspace - docs, smart docs in Markdown, and the other kinds of file the editors make. Read it before writing to a document.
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
- `slide`, `base` and `board` (a presentation, a smart table, a whiteboard) are made empty; what is in them cannot be changed from here yet.

## Read and write

- `capability:office.doc.read` answers with the text, a paragraph per line, headings starting with `#`.
- `capability:office.doc.write` with `mode` `append` (the default) adds paragraphs at the end; `replace` puts the text in place of everything, Markdown for a smart doc. Replacing is a change the person should have asked for: read the document first and say what will go.
- A document open in someone's editor receives your change as they work; read back to see it beside theirs.
