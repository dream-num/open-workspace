# Chat

People writing to people: direct conversations, group conversations and spaces. The interface and the module are built here. The messages are carried by Matrix: `matrix-js-sdk` in the client and Tuwunel, a Rust homeserver, behind a provider.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | M1, G7; its calls in R2; its voice input in V3 and V5, in the [roadmap](../../docs/roadmap.md) |
| Requirements | [Chat](../../docs/requirements-chat.md): CHAT-001 to CHAT-127, scenarios CAT-01 to CAT-66; COM-01, COM-03, COM-08, SUP-01, GLB-049; for voice input VOI-030 to VOI-034; for its calls RTC-001, RTC-005, RTC-007, RTC-008, RTC-013, RTC-014, RTC-022 ([calls, Meet and meeting records](../../docs/requirements-rtc-meet.md)) |
| Read first | [The Chat requirements](../../docs/requirements-chat.md), [decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md), [decision 0026](../../docs/decisions/0026-chat-files-and-guests.md), [which Google product each part follows](../../docs/ui/references.md), [Google Chat, measured](../../docs/ui/chat.md) |
| Depends on | `platform/*`, `modules/organization`, `modules/authorization`, `modules/drive`; `modules/rtc` for calls, when it is installed |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started; `client/`, greyed in the launcher with a page that says what is coming. |

## Owns

- Conversations as resources of the workspace, and their mapping to Matrix rooms
- The Chat client, with Google Chat as a layout reference and Slack as a reference for threads and unread activity
- The Matrix provider: accounts, sessions, members and roles carried over to the homeserver
- The file card and the meeting card in a message; notifications and unread counts from chat
- Calls from a conversation: starting one, ringing, missed calls, the call card, on the shared calls of `modules/rtc`

## Offers to others

- The chat contract, with the Matrix provider as the default
- `chat.room.*`, `chat.message.send` for the API, MCP and flows; versioned conversation events and scoped app grants in the [integration plan](PLAN.md#optional-integration-pilots-after-the-first-release)

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| M1.0 | The verification of `matrix-js-sdk` with Tuwunel against the criteria in the plan, written down, with a yes or a no | planned |
| M1.1 | The provider: users, sessions, rooms, members, revocation, the event stream | planned |
| M1.2 | First release: direct and group conversations, spaces, threads, unread state and notifications that open the source message, guests in direct messages and in spaces that allow them | planned |
| M1.3 | First release: permission-checked Drive cards, uploads into the sender's Drive, grants to a conversation, opening a file and returning to the original thread | planned |
| M1.4 | Search, retention, the Admin page and meeting cards | planned |
| After the first release | Optional app grants and event subscriptions, GitHub notifications, and an agent task started by a mention | planned |
| R2 | Calls from a conversation: direct and group, ringing, the call card as a projection of the call's state (`chat.call.start`, `chat.call.invite`) | planned |
| Later | Encrypted conversations as an option; federation and bridges, where an organization wants them | planned |
| G7 | Messages ordered by server instants, each reader's own times and day groups; notifications per recipient (GAT-27) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The homeserver's storage is not changed: no fork of the homeserver is kept here
- The workspace is where the rules come from, and the homeserver has to enforce them: hiding something in the client is not a rule
- A call in a conversation uses the workspace's own call protocol, not Matrix's: other Matrix clients cannot join it (RTC-005)
- End-to-end encryption is off by default, and an option for a conversation where the organization allows it. An encrypted conversation has no search, starts no flow, gives Copilot nothing and is audited only for who wrote and when; the client says so before it is turned on
- A file in a message is a reference to Drive, never bytes in the homeserver. Reading a message gives no access to the file
- Federation is off unless an administrator turns it on
- Does not depend on Copilot or AG-UI
- Nextcloud Talk is a reference for design, not code to copy
