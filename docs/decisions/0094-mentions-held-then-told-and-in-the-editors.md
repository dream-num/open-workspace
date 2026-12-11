# 0094 Mentions: told after a delay that can be undone, and written in the editors as the SDK's own fields and ranges

Date: 2026-12-10. Status: accepted, by the owner's decisions of that day; the stage named in point 8 and the names in code are proposed, and nothing of it is built. Extends [decision 0030](0030-people-and-mentions.md) (one directory, one card, one @ picker) and [decision 0052](0052-notifications-rendered-per-reader.md) (notifications told once by a business key).

## Context

Decision 0030 gave every app one directory, one @ picker and one person card, and package PE1 built them in the client core. Its status says what is missing: Chat, to-dos, comments and Mail do not use the picker and mentions yet. Three things were not settled:

- **When a person is told.** Today a module that publishes `<module>.mention.created` has its mention told at once. A name picked by mistake, or removed a moment later while the author is still typing, has then already rung someone's phone.
- **What a mention is inside Office's text.** The Univer SDK has two forms of its own: a field in a document's text, and a mention range in a comment. The page leaves the SDK's mention service to the collaboration client, and the server reads no mentions from a document.
- **The card on a mention in a sent comment.** The SDK's user-info component has no scene for it.

## Decision

1. **One mention panel and one person card, in the editors too.** The panel that opens on @ and the card that opens on a name are the client core's, filled from the directory (decision 0030), in the body of a document, in a cell and the formula bar, in a shape and in a comment. No editor draws its own.
2. **A mention is told after a delay, and can be undone before it.** The notifications module holds a mention for a delay the organization sets and drops it when the mention is removed before the delay ends. The author sees a notice of the platform, "will be notified in N seconds · Undo". The delay is a setting administrators change; its default is a published default of the industry, named with its source where the setting is written (the repository guide, "A number is not a question").
3. **The notifications module holds the delay for every app.** A module publishes its mention as before and publishes its removal; holding, dropping and telling once are in one place. Chat and to-dos adopt it first. A person chooses whether a mention also raises an attention card.
4. **In Office's text a mention is a `FIELD` that carries the person's id in its instruction**, in a document's body, in a cell's and the formula bar's text and in a shape, by the owner's integration note. The name shown is drawn from the id when read (PEO-004). Mentions are off inside a formula.
5. **In a comment a mention is the comment's own `MENTION` range**, written by the same panel on the default comment editor.
6. **The server reads mentions from committed content.** For text it compares the mentions before and after a commit; for a comment it reads the comment's content, not the SDK's list of mentions. It then publishes `office.mention.created` and the removal. A page cannot have someone told by saying so, and a mention written by a program through the document tools is told like a person's.
7. **The card on a mention in a sent comment waits for the SDK.** Cards open on mentions in the body, in a comment being written and on a comment's author. Nothing is drawn over the SDK's comment panel to imitate the rest.
8. **The stages of a decision this serves** (decision 0084, section 5): `notice`, since a mention is how a person learns that something concerns them, and `discuss`, since it brings them into the thread where the matter is discussed. Proposed with this record; the owner confirms it on its pull request.

A mention still grants nothing (decision 0030, PEO-005), and is told once (PEO-006): the delay changes when, not how often.

## Alternatives refused

- **Telling at once.** A slip of the hand cannot be taken back once a phone has rung, and removing the name afterwards leaves a notification that points at nothing.
- **Each app holding its own delay.** The same timer written in Chat, to-dos and Office, with three ways to undo; and a mention seen in one app could still be told by another.
- **Holding the delay in the page.** A closed tab would lose the mention or tell it early, and a program's mention would have no delay at all.
- **A mention in Office's text as styled text or a link.** It would not survive a rename, could be forged by pasting, and the server could not tell it from a name.
- **Trusting the SDK's list of a comment's mentions, or the page's word, on the server.** What is told must follow from what was committed.
- **Drawing a card of our own over the sent comment's mention.** It would sit on top of an SDK component the workspace does not own and break with its next version; the repository guide asks that what the SDK cannot do is not faked.

## Consequences

- The roadmap gets the packages MN1 to MN4 ([roadmap](../roadmap.md#one-drive-and-one-set-of-people)).
- The acceptance scenarios of PE1 that waited for the apps can pass: PAT-04 with comments, PAT-03 with the cards, PAT-07 with the held notification.
- Asked of Univer: a `comment-mention` scene for the user-info component, the default comment panel passing a custom editor component through, and the Pro comment data source reading mentions in the comment's own format.
- The Univer SDK stays in `modules/office`; the panel and the card reach the editors as components of the client core.

## Amendment, 2026-12-10: in Chat only the mention's own alert is held

The owner, 2026-12-10, on the question of what Undo takes back in Chat (pull request #1302):

- **In Chat the message is delivered at once; only the mention's alert is held.** The message appears in the conversation and counts as an ordinary unread for everyone, the person named included. A notification of it as a plain message follows the conversation's own notification rules at once.
- **What marks it as a mention for that person waits for the delay** and is dropped on Undo or when the mention is edited out: the browser's notification raised for a mention, the mention count as distinct from the unread count, the Mentions view, the entry in the person's agent's inbox, and the bell and the card. Whoever hears of mentions only therefore hears nothing until the delay ends.
- **A mention of everyone, and of a group, follows the same rule.**
- **The notice says what is true there:** after an Undo in Chat, that the person will not be notified of the mention and can still see the message, not that nobody was notified.

Point 2 stands for every app: the delay and the undo are one mechanism in the notifications module. A module that has marks of its own for a mention holds them back and raises them when that module says the person was told.

Chat does not expand a group into its members: a mention of a group marks and tells nobody there, before MN1 and since, so the rule for a group applies where a module expands one.

Two details the owner settled after the second review of #1302, written in the designs of [notifications](../../modules/notifications/DESIGN.md#how-it-works) and [Chat](../../modules/chat/DESIGN.md): following a thread because one was named there is part of the mention, so that follow is made when the alert is raised and never after an Undo; and the marks of a member who muted the conversation, chose None there or paused notifications are held and dropped on Undo like anyone's, the alert telling them nothing when the delay ends. What such a member chose stays theirs: no event that others may read says it ([#1290](https://github.com/dream-num/open-workspace/issues/1290)).

## Amendment, 2026-12-11: mentioning someone who cannot open the document

The owner, 2026-12-11, on the question MN2 raised ([#1291](https://github.com/dream-num/open-workspace/issues/1291)): it works as in Google Docs.

- When the author picks a person who cannot read the document, the page says so before anything is written and offers **Share with them**, which opens sharing for that person with a role within what the author may grant, after which the mention is written and told as usual after the delay, or **Mention without notifying**, which writes the mention and tells nobody. Cancel writes nothing.
- The dialog is the "who cannot open it" dialog OD3 moves into the platform ([#1288](https://github.com/dream-num/open-workspace/issues/1288)), built there or in a small step right after it; MN2's design and OD3 point to each other.
- Programs get the same choice: a mention capability that names someone who cannot read answers with that fact and acts only on an explicit `share` or `withoutNotifying`.
- Until the dialog exists, a person who cannot read the document is not told.

## Note, 2026-12-11: who is told of a mention in Office's text (MN2)

Decided for the package MN2 by its coordinator, not by the owner, and to be confirmed by the owner when the package is merged: a person is told only of a mention someone newly picked for them in that document, and once, as copying a Google document notifies nobody. Copying a document, a template, an import, duplicating a sheet, pasting or moving a mention tells nobody. A mention taken out and put back before its delay ended, by a cut and paste or Undo and Redo, is held again and told once; put back after it was told, it tells nobody again. A field written without saying where it was picked, by a program, is taken as picked where it stands (point 6). [Office's design](../../modules/office/DESIGN.md#mentions-in-the-text-mn2) lists each case.

## Open

- **Whether a mention is also delivered as a message in Chat.** First it is told by the bell and, where the person chose it, an attention card. Not decided; asked of the owner.
- Mentions in text and in comments, written, reopened and synchronized between two editors, are verified on the pinned SDK (1.6.0) before MN2 and MN3 start.
- Mentions in Google Docs and in its comments are still to be measured in the Business Plus test organization; the measures go to [ui/](../ui/README.md) with the packages that build them.
