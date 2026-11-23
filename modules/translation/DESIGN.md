# Translation design

The public document operation creates a copy after a person requests translation. It takes the source Drive file, optional destination folder and name, source and target languages, and an optional organization glossary. The ordinary workspace task carries the new file when it completes. A chat translation belongs to the reader requesting it. The chat message remains as posted.

## Saved editor content

The translator receives the human text in an ordered array. The original Univer snapshot stays in the workspace. Text positions in documents use UTF-16 offsets. The translation plan splits the source at formatting and annotation boundaries, preserves its structural control characters, and recalculates all referenced positions after replacing the prose. Hyperlink targets, opaque DOCX data, style properties and identifiers stay attached to their original ranges.

In a workbook only text cells are translated. Sheet names, defined names, formulas and their displayed values remain together so references and calculations retain their original meaning. Presentations use individual text boxes, placeholders, speaker notes and shape labels. A rich-text field and its plain display copy share one translation. A malformed provider response fails the request before any result is published.

## AI-07

Use a saved document with styled text and a glossary term, a spreadsheet with a formula and cached value, and a presentation with a formatted text element. Request translation first through a language model and then through DeepL. Open each resulting copy with the editor. Check the source, formatting, formula and result, and the glossary term on SQLite and PostgreSQL. Also exercise refusal after source permission is revoked, a cancelled or retried task, and a chat translation visible only to its requesting reader.

## Automatic translation (A5)

Target, not built. [Models, section 8](../../docs/design/models.md#8-translation) has the setting, what a reader sees and what is kept; [decision 0053](../../docs/decisions/0053-automatic-translation-and-dedicated-services.md) has why.

- **The setting.** `translation.automatic` is declared in this module's manifest and resolved by the configuration service for the deployment, the organization and the person, with sources and locks. Chat's settings show the person's switch under "Message & Media"; Admin › Apps › Translation shows the organization's and the deployment's.
- **The capability.** `translation.message.translate` grows by addition: `messages`, a list in one conversation, beside the single `message`; each answer carries the language found, or says the message needs no translation. The page calls it for the messages it shows; a program for those it may read. The three access checks of today's single message apply to each one.
- **Kept translations.** This module owns them: the message, its revision, the target language, the glossary's version, the text and the language found. Chat's events for an edited or removed message and for retention remove them. SQL in `platform/database`, on both databases.
- **The translation service.** The manifest declares the kinds of dedicated service the module's uses accept. Its Admin page adds one from a preset, tests it and seals its key through `models` capabilities; the adapters and the calls stay in `modules/models`. A connection of the kind DeepL made before A5 is moved to the page as stored data.
- **The default client.** The action A3 added stays on a message that is not shown translated. Its result line ([ui/chat-translation.md](../../docs/ui/chat-translation.md)) and the control under an automatically translated message become one component, following Google's ([ui/chat.md](../../docs/ui/chat.md#translate)).
- **Features.** With A6 the module declares two: "Translation of documents" (`translation.document`, sends documents, runs when asked) and "Translation in Chat" (`translation.message`, sends messages, runs by itself for readers who turned automatic translation on). Both are off until an administrator turns them on ([decision 0054](../../docs/decisions/0054-ai-features-are-turned-on.md)).
- **Without a translator.** A read capability, `translation.status.get`, answers for the caller's organization whether `translation.message` and `translation.document` have a translator, from `ModelService.available`. The page asks it with the conversation; without a translator it renders neither the action nor the switch, and the translate capabilities refuse with the standard "not configured" error.

Must pass: CAT-44 to CAT-46 of the [requirements on Chat](../../docs/requirements-chat.md), and AI-09.
