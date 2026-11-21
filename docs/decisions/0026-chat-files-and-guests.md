# 0026 Every file in Chat is a Drive file, a conversation can be granted access, and Chat's first release admits the organization's guests

Date: 2026-11-21. Status: accepted, by the owner's answers of that day.

## Context

The owner's supplementary Chat requirements ([requirements-chat.md](../requirements-chat.md)) put Drive file cards in the first release. Three questions had more than one answer:

- where a file uploaded in Chat from a device is kept: in the message provider's own media store, as Google Chat and Matrix clients keep attachments, or in Drive;
- how the people of a conversation get access to a file sent there: a grant to each present member, or a grant to the conversation that follows its membership, as Google Drive allows for a Chat space;
- whether people from outside the company take part in the first release, and as what: the organization's guests, accounts of other organizations through federation, or nobody yet.

## Decision

1. **Drive keeps every file.** An upload goes to the sender's Drive, in a folder kept for Chat with one folder per conversation, and is sent as a card like any Drive file (CHAT-042). Permissions, the trash, versions, search, retention and the organization's policies on files then have one place, and a file sent in Chat is managed like every other. The message provider stores no documents or images of its own. Voice messages are the one exception, settled by the owner the same day: a recording belongs to its message and is kept with it in the provider's media store, and its transcript is the message's text, which search and agents read.
2. **A conversation can be granted access**, from the first release. Besides granting each present member, a sender may grant a file to the conversation, so that access follows its membership and ends for whoever leaves. The authorization service accepts the conversation as a subject; Chat answers who its members are. A grant names a role and stays under the file's settings and the organization's guest policy.
3. **Guests in the first release are the organization's guests.** People outside the company take part with a guest membership of the organization (W4), as accounts of its own message server. They are in direct messages and in spaces that allow guests, marked "External", and cannot manage a space, enable apps or start agent tasks (CHAT-060 to CHAT-066). Federation with other organizations' servers stays later, and the server's federation stays off.

## Consequences

- Chat needs Drive's upload, its folders and its Share step in the first release; the card is the only way a file appears in a message.
- Google Chat keeps uploads in Chat; here they are in the sender's Drive, so a file outlives the message and its owner decides who keeps access.
- `modules/authorization` gains a subject kind that a module provides, with Chat as the first.
- Matrix history visibility and guest accounts are part of package M1's verification.
- Voice messages' recordings are in the provider's media store, so its backup carries them; an organization may keep them for less time than their transcripts.
