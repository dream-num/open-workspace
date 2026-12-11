# 0093 One Drive: a file owns its parts, every app picks and uploads through one picker, and a file remembers where it was sent

Date: 2026-12-10. Status: accepted, by the owner's decisions of that day; the names in code are proposed, and nothing of it is built. Extends [decision 0011](0011-file-model-is-the-platforms.md) (the file model is the platform's), [decision 0022](0022-editors-on-collaboration.md) (the editors on the collaboration service), [decision 0026](0026-chat-files-and-guests.md) (every file in Chat is a Drive file) and [decision 0092](0092-image-editor-in-phase-1.md) (the image file keeps its source).

## Context

Decision 0026 made Drive the place of every file sent in Chat. The other apps did not follow one rule, and on 2026-12-10 the code keeps content in more than one place and chooses it in more than one way:

- **Pictures inside Office documents** are kept by the Univer SDK's own file service (`UniverFileService`, `FileSource.UnitEmbedded`), with ids of its own beside Drive's. Drive does not know them: they are not copied, deleted or counted with the file by Drive's own rules, and their access is checked by a guard written for that store.
- **The image editor's source** is base64 inside the image file's content ([the contract](../../modules/media/contracts/image.ts), version 1), which is why a source is limited to 24 MB.
- **Three pickers.** Chat, Mail and Copilot each have a dialog of their own to choose a Drive file, and the other apps have none.
- **Uploads from an app.** Chat keeps a folder per conversation in the sender's Drive and claims it itself; no other app has such a place.
- **Meet's in-call chat and to-dos** take text only.
- **No file knows where it was sent**, so Drive cannot answer "what did I send in that meeting".

## Decision

1. **Drive is the only store and the only catalog.** A file owns its bytes. No module keeps a second set of file ids, and nothing keeps bytes as base64 in a document's content; the mode that runs in the browser alone, without a server, is the one exception.
2. **A file has parts.** A part is named bytes a file owns: a picture in a document, the source of an image file. A part is written once under its hash, copied and deleted with its file, counted in the file's quota, and read and written under the file's own access, by the page through the client core and by server modules through the documents port. Drive provides parts; the contracts are settled in the core first, alone.
3. **Two kinds of reference, both Drive's ids.**

   | Reference | Names | Whose access decides |
   | --- | --- | --- |
   | A link | Another file | The linked file's |
   | A part | Bytes the file owns | The owning file's |

   A card in a message, a to-do or an event is a link. A picture placed in a document is a part, also when it was chosen from Drive: the document keeps its own copy, so it does not change or disappear with the file it came from.
4. **Office's pictures and the image editor's source move onto parts.** The SDK's interfaces for pictures, `IImageIoService` in the page and `UniverFileService` on the server, are answered from parts; Univer's file store is not kept as a second catalog. Pictures already stored move forward on both databases. The image file's content becomes version 2 with its source as a part; version 1 is still read and is upgraded on the next save, and the 24 MB limit goes. Files a conversion needs for a moment are kept in a temporary area that is swept, not in the catalog.
5. **One picker, in the client core.** Recent, My files, Shared with me, Shared drives, search and Upload, with options for the kinds offered, one or many, folders, protected files and a limit. The dialog that says who cannot open a chosen file moves to the platform with it. Chat, Mail and Copilot adopt it and their own pickers are removed; every other app that takes a file uses it.
6. **An upload from an app goes to the uploader's Drive, under `App/Place`**, as Chat's do today (decision 0026): `Chat/<conversation>`, `Meet/<meeting>`. Drive provides the folder through a port; no module claims folders of its own. Copilot's uploads follow the same rule (the owner, 2026-12-11): `Copilot/<conversation>`, kept until the person deletes them, also when the conversation is deleted. The folder "Copilot temporary files" that Copilot kept before, and whose files it moved to Trash after 30 days untouched, stays where it is with its files; nothing in it is trashed by Copilot any more and no new one is made.
7. **Where a file was sent is recorded on the file**, by Drive, when the picker's choice is sent. Drive shows it as "Sent in" in a file's details, filters by it (Source), and reads `source:` in the query line of [decision 0090](0090-drive-search-query.md).
8. **Meet's in-call chat takes Drive links as cards and attachments**, and a call lists its files; `meet.message.post` takes file ids. It stays plain text otherwise.
9. **To-dos take Drive links as cards, not uploads.**
10. **The stages of a decision this serves** (decision 0084, section 5): parts, the picker and attachments serve `prepare` and `discuss`, since material is gathered and put in front of the people who discuss it; where a file was sent serves `review`, since it is the trace of what was shown to whom.

What a person can do here a program can do: parts, the upload folder, where a file was sent and Meet's attachments are capabilities over HTTP, MCP, the command line and flows, like the rest of Drive.

## What differs from Google, on purpose

- **Meet's in-call chat takes Drive files.** Google Meet's in-call messages are text; this was not measured again for this record. Here a file shown during a meeting is a card in its chat and is recorded on the file, so the meeting's material can be found afterwards. The owner chose this for the trace (2026-12-10).
- **Uploads live in the uploader's Drive in every app**, as decision 0026 already chose for Chat against Google Chat's own store.

## Alternatives refused

- **Keeping Univer's file store beside Drive.** Two catalogs with two sets of ids: copies, deletion, quota, retention and access would each be written twice, and one of them outside the authorization service.
- **A picture in a document as a link to a Drive file.** A document would lose its pictures when the linked file is trashed, changed or no longer shared with the reader, and every reader would need access to every picture's file.
- **Each app keeping its own picker.** Three exist and differ; an option added to one is missing in the others, and "who cannot open this" would be answered differently per app.
- **An upload store per app.** Decision 0026 refused it for Chat; the same reasons hold for Meet and Mail.
- **Uploads in to-dos.** A to-do points at material; it is not a place where material is kept. Not built.
- **Rich text in Meet's chat.** Not built: the chat gains the cards the trace needs and nothing else.

## Consequences

- The roadmap gets the packages OD1 to OD4 ([roadmap](../roadmap.md#one-drive-and-one-set-of-people)). The image editor's steps P1.3 and P1.4 follow OD2 in the same line and stay where they are planned ([modules/media](../../modules/media/README.md#plan)).
- `platform/core`, `platform/server-core` and `platform/client-core` get the contracts of parts and of the picker in small commits of their own, as the repository guide asks for the platform.
- Stored data moves forward: existing pictures and version 1 image files are read after the change on SQLite and PostgreSQL, and nobody repairs a file by hand ([decision 0075](0075-trial-internet-stored-data-imports-data-nodes.md)).
- The SDK stays in `modules/office`: the adapters that answer its picture interfaces from parts live there, and Drive learns nothing of Univer.

## Open

- Whether `UniverFileService`'s record adapter can be answered from parts is verified on the pinned SDK (1.6.0) before OD2 starts. If it cannot, OD2 says so on its issue and this record is superseded, not worked around.
- Whether Meet's upload folder is per meeting or per call. Proposed: per meeting.
- Google's file picker, Insert › Image in Docs and Drive's Source filter are still to be measured in the Business Plus test organization; the measures go to [ui/](../ui/README.md) with the packages that build them.
