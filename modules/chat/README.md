# Chat

People writing to people: rooms, direct conversations, messages, notifications. Built here.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | M1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-01, COM-03, COM-08, SUP-01 |
| Read first | [Decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md) |
| Depends on | `platform/*`, `modules/organization`, `modules/authorization` |
| Today | Nothing. |

## Owns

- Rooms, memberships of rooms, messages, attachments as references to files
- The live channel, notifications and unread counts, which other modules use too

## Offers to others

- The chat contract with our implementation as the default provider; `chat.message.send` and events for flows

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| M1.1 | The contract; rooms and messages in the workspace database; the live channel | planned |
| M1.2 | Notifications and unread counts in the launcher; files as references that grant nothing | planned |
| Later | A Rust gateway for delivery when measurement asks for it; Matrix at the edge | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Does not depend on Copilot or AG-UI
- Receiving a message gives no access to a file it mentions
- Nextcloud Talk is a reference for design, not code to copy
