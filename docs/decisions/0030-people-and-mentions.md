# 0030 People and mentions: one directory, one card, one @ picker, shared by every app

Date: 2026-11-21. Status: accepted, by the owner's statement of that day; the names in code are proposed.

## Context

The owner asked for related members picked with @ in to-dos and for @ in Chat, and said the mention should be a shared capability, function and interface together, reused by every app, as authorization and the people themselves already are ([requirements-people-and-mentions.md](../requirements-people-and-mentions.md)). Chat's requirements already make a mention a reference (CHAT-011); comments in the editors, Mail's recipients and Calendar's guests need the same picking. What was not settled:

- who keeps the directory every app searches, and under which policy;
- where the picker and the card live, so that no module builds its own;
- what a mention is as data, and who tells the person;
- whether a mention gives access.

## Decision

1. **The organization module keeps the directory.** It already has members, groups and guests (decision 0020); it serves `organization.people.search` and `get` under the organization's policy of who may find whom, and adds each member's Workspace Agent (decision 0032). Contacts join later from the contacts module, through a port in the core, marked as outside.
2. **The client core keeps the picker and the card.** `PeoplePicker`, the @ behavior for any text input, and `PersonCard` are components of `platform/client-core`, filled from the directory capability, so a module gets them by declaring where its text takes mentions. The editors connect the same directory to the Univer SDK's own mention points in comments where it has them.
3. **A mention is a reference in the core.** `MentionRef` names a person, group or agent by id with the resource and anchor where it was made; text is drawn from the id when read. Each module publishes `<module>.mention.created`, and the notifications module (K3) tells each person once, by their settings.
4. **A mention grants nothing.** The author is told when the mentioned person cannot read the place and may share it under their own right; otherwise the person learns only that they were mentioned. Adding a related member to a to-do is a grant on that to-do alone.

## Consequences

- The roadmap gets package PE1, people and mentions, which Chat (M1), to-dos (L2), comments and Mail's compose use; until it lands, none of them builds a picker of its own.
- `platform/client-core` and `platform/core` get small commits of their own for the components and `MentionRef`, as the repository guide asks for the platform.
- Chat's CHAT-011 becomes the rule of every app.
- Searching names by their readings needs the collation and transliteration of G5.
