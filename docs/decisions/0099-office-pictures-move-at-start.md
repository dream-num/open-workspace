# 0099 Office's stored pictures move onto parts at each start, and the SDK's records stay read-only meanwhile

Date: 2026-12-11. Status: proposed with OD2's third step ([#1326](https://github.com/dream-num/open-workspace/pull/1326)), for the owner to accept. Applies [decision 0093](0093-one-drive-file-parts-and-one-picker.md), point 4 ("Pictures already stored move forward on both databases"), and [decision 0075](0075-trial-internet-stored-data-imports-data-nodes.md) (stored data never loses what people saved).

## Context

Before OD2, the Univer SDK kept every picture and attachment of a document as a record of its own (`FileSource.UnitEmbedded`) and its bytes in its own store: on PostgreSQL in its schema, on SQLite in `collaboration.sqlite` beside the workspace's database, the bytes in the data directory's `files` folder or the object store's `univer/files`. A document names such a picture by the record's id. A copy of a document, and a document made from an organization template, name the original's id too, since nothing copied the record; such a picture was read under the original's access.

Decision 0093 says these pictures move forward and are not kept as a second catalog; it does not say how, nor what becomes of the copies that name another document's picture.

## Decision

1. **The move runs at each start, where the worker runs, in the background** (`modules/office/server/pictures-move.ts`). Each record becomes a part of the Drive file its unit is, under the record's id, which is what the content names, through the documents port's `adoptPart`, which asks no access, lock, quota or limit of bytes that were the file's already. No document's content is rewritten. A record whose part is there is passed over without its bytes being read, and a pass that moved or found every record leaves a mark in the SDK's store that says where its last page of records began, so later starts read that page and what a server of an older version kept after it, and no more; a start without Drive's parts takes the mark away.
2. **Moved pictures count.** They start counting in their file's storage, which they did not before. An owner the move puts over their quota keeps every file and picture and can read and save as before; what adds bytes (a new picture, a copy, a save that grows) is refused with the storage's message until they free space, as for anyone over quota. The move itself never stops on a quota.
3. **The SDK's records and bytes stay where they are, read-only, until a later step removes them.** The SDK's adapters still answer a picture the parts do not have, so pictures render before, during and after the move, and a copy made before parts keeps reading its original's picture under the original's access, as it did. Nothing new is written there: the editors' uploads and the tools' pictures are parts.

## Alternatives refused

- **An administrator's command.** Someone has to know of it and run it, on every installation, and until then the SDK's store stays the catalog of every older picture; decision 0075 says nobody repairs stored data by hand.
- **A step of the schema migrations.** On SQLite the records are in another database file than the one the migrations run on, and the bytes are moved between two stores of bytes; neither is SQL.
- **Removing the records once moved.** A copy made before parts names its original's picture and owns no part of it: removing the record would take the picture from the copy for everyone who reads it today. Giving such copies their own parts needs either a pass over every document's content, which the SDK has no list of units for, or a part given the first time someone who may read both documents asks for it. Which, and when the records go, is open in [Office's design](../../modules/office/DESIGN.md#open).
