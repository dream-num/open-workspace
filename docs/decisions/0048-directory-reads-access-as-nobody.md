# 0048 The directory reads who shares what as nobody's administrator, and a comment's mentions are its module's events

Date: 2026-11-22. Status: proposed, by package PE1 under [decision 0030](0030-people-and-mentions.md); the owner may change it.

## Context

[Decision 0030](0030-people-and-mentions.md) gives the directory to the organization module, under the organization's policy of who may find whom: a guest finds only the people of the documents, conversations and to-dos they share. Whom a guest shares a document with is the authorization service's to answer, from each document's owner and grants, which a guest may not be allowed to list (`list_access`). The same service says whether a person mentioned in a comment can open the document, which its author must be told before sending (PEO-005).

The Univer SDK keeps a comment's mentions as ranges of its text naming a person by id, sends them to the server, and draws the label stored in the text. Its comment box, in version 1.5.2, opens no menu on @. The comments are served by the `exchange` module, the Office editors' collaboration.

## Decision

1. **The directory asks the authorization service as an administrator of nobody's content**: a context of the organization's administrator role with the directory as its system actor, used only to read who has a document. What leaves the module is ids of people the caller may find, never what a document holds. A person's own context is made to ask whether they can open a place, after the caller was asked first.
2. **Whom a guest finds**: the owners and the people granted the documents shared with them, a group's people through it, and not "everyone in the organization" when a document is shared with all members. Conversations and to-dos join when their modules do.
3. **Full pinyin from a dictionary on the server** (`pinyin-pro`), initial letters from the runtime's collation; a Japanese name in kanji is found by its characters until the directory carries a reading.
4. **@ in the editors' comments is the workspace's menu**, opened from the comment box's text and caret as the SDK's commands change them, and the person picked is written as the SDK's own mention range. Mentions are events of the module that keeps the comments, `exchange.mention.created`, one per person and comment, and for an edited comment only for the people it newly names. Labels are written again from names whenever comments are read.

## Consequences

- PEO-006 names `office.mention.created`; the event is `exchange.mention.created` because the `exchange` module declares it. A rename of the module renames the event.
- The SDK's own @ menu, when it comes, can replace the workspace's in the comment box without changing the data.
- A guest who owns a document finds the people they shared it with only once the authorization service lists what a person owns.
