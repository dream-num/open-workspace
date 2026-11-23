# Translation design

The public document operation creates a copy after a person requests translation. It takes the source Drive file, optional destination folder and name, source and target languages, and an optional organization glossary. The ordinary workspace task carries the new file when it completes. A chat translation belongs to the reader requesting it. The chat message remains as posted.

## Saved editor content

The translator receives the human text in an ordered array. The original Univer snapshot stays in the workspace. Text positions in documents use UTF-16 offsets. The translation plan splits the source at formatting and annotation boundaries, preserves its structural control characters, and recalculates all referenced positions after replacing the prose. Hyperlink targets, opaque DOCX data, style properties and identifiers stay attached to their original ranges.

In a workbook only text cells are translated. Sheet names, defined names, formulas and their displayed values remain together so references and calculations retain their original meaning. Presentations use individual text boxes, placeholders, speaker notes and shape labels. A rich-text field and its plain display copy share one translation. A malformed provider response fails the request before any result is published.

## AI-07

Use a saved document with styled text and a glossary term, a spreadsheet with a formula and cached value, and a presentation with a formatted text element. Request translation first through a language model and then through DeepL. Open each resulting copy with the editor. Check the source, formatting, formula and result, and the glossary term on SQLite and PostgreSQL. Also exercise refusal after source permission is revoked, a cancelled or retried task, and a chat translation visible only to its requesting reader.
