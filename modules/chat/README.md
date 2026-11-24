# Chat

People writing to people: direct conversations, group conversations and spaces. The interface and the module are built here. M1.1 qualifies Matrix/Tuwunel behind the [Workspace search boundary](../../docs/decisions/0039-controlled-chat-search.md).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | M1, G7; its calls in R2; its voice input in V3 and V5, in the [roadmap](../../docs/roadmap.md) |
| Requirements | [Chat](../../docs/requirements-chat.md): CHAT-001 to CHAT-128, scenarios CAT-01 to CAT-66; COM-01, COM-03, COM-08, SUP-01, GLB-049; for voice input VOI-030 to VOI-034; for its calls RTC-001, RTC-005, RTC-007, RTC-008, RTC-013, RTC-014, RTC-022 ([calls, Meet and meeting records](../../docs/requirements-rtc-meet.md)) |
| Read first | [The Chat requirements](../../docs/requirements-chat.md), [decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md), [decision 0026](../../docs/decisions/0026-chat-files-and-guests.md), [which Google product each part follows](../../docs/ui/references.md), [Google Chat, measured](../../docs/ui/chat.md) |
| Depends on | `platform/*`, `modules/organization`, `modules/authorization`, `modules/drive`; `modules/rtc` for calls, when it is installed |
| Today | Chat runs where an organization has a Matrix homeserver (Tuwunel, run apart): direct and group conversations, spaces, threads, read positions per thread, notifications, guests, history grants, Drive cards and uploads with the way back to the thread, search under the workspace's control, retention and Admin › Apps › Chat. The page reads through the Chat service ([decision 0049](../../docs/decisions/0049-chat-page-reads-through-the-service.md)). Without a homeserver Chat says it is not set up (AT-20). Where calls are installed, a conversation starts a call and shows it as a card that follows the call ([DESIGN](DESIGN.md#calls)). Where the knowledge module is installed, messages are a source of the content index, found only by those who read them in Chat ([DESIGN](DESIGN.md#data)). The [Tuwunel provider probe](../../tests/verification/chat/README.md#recover-a-limited-room-timeline) verifies ordered catch-up after 425 messages and an edit. The SQLite paging test covers a 100,000-message conversation; the [deployment workload](../../tests/perf/chat-deployment.md) measures delivery to a browser; its latest measurements miss the release latency and throughput criteria of CHAT-120 and CHAT-121 (CAT-27). The first release ships saying so, as CHAT-128 asks, and the second phase takes the figure up with a named reference deployment and the locks of N6 ([decision 0064](../../docs/decisions/0064-load-figures-wait-for-the-second-phase.md)) |

## Owns

- Conversations as resources of the workspace, with messages, members and rooms behind a provider
- The Chat client, with Google Chat as a layout reference and Slack as a reference for threads and unread activity
- The Chat provider and its access checks for members and roles
- The file card and the meeting card in a message; notifications and unread counts from chat
- Calls from a conversation: starting one, ringing, missed calls, the call card, on the shared calls of `modules/rtc`

## Offers to others

- The Chat contract and the provider behind it
- `chat.conversation.*`, `chat.member.*`, `chat.message.*`, `chat.thread.*`, `chat.read.mark` and the rest of `chat.*` for the API, MCP, the command line and flows; the `chat.*` events, on a conversation or on the reader's inbox, for audit, flows, subscriptions and phone notifications (K3); scoped app grants in the [integration plan](PLAN.md#optional-integration-pilots-after-the-first-release)
- The subject `chat.conversation` for Drive grants, whose members the authorization service asks Chat for, with a ceiling for guests

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| M1.0 | [Verification of Matrix with Tuwunel](VERIFICATION.md) and the decision to qualify it with Workspace-controlled search | done |
| M1.1 | The provider: users, sessions, rooms, members, revocation, the event stream | done |
| M1.2 | First release: direct and group conversations, spaces, threads, unread state and notifications that open the source message, guests in direct messages and in spaces that allow them | done, without CAT-27: the deployed load test misses CHAT-120 and CHAT-121 and waits for the second phase ([decision 0064](../../docs/decisions/0064-load-figures-wait-for-the-second-phase.md)) |
| M1.3 | First release: permission-checked Drive cards, uploads into the sender's Drive, grants to a conversation, opening a file and returning to the original thread | done |
| M1.4 | Search, retention, the Admin page and meeting cards | done; a meeting card's Join waits for Meet |
| After the first release | Optional app grants and event subscriptions, GitHub notifications, and an agent task started by a mention | planned |
| R2 | Calls from a conversation: direct and group, ringing, the call card as a projection of the call's state (`chat.call.start`) | done. Members join a running call by being members, so there is no `chat.call.invite`; a missed call has its card, and the notifications module tells it (RTC-056) |
| Later | Encrypted conversations as an option; federation and bridges, where an organization wants them | planned |
| G7 | Messages ordered by server instants, each reader's own times and day groups; notifications per recipient (GAT-27) | planned |

Set a step's state to `in review` while the step is under review and `done` when the step is merged. Keep the "Today" line true.

## Rules here

- The homeserver's storage is not changed: no fork of the homeserver is kept here
- Workspace owns the access rules. The service and the homeserver enforce them on the paths they serve
- A call in a conversation uses the workspace's own call protocol, not Matrix's: other Matrix clients cannot join it (RTC-005)
- End-to-end encryption is off by default, and an option for a conversation where the organization allows it. An encrypted conversation has no search, starts no flow, gives Copilot nothing and is audited only for who wrote and when; the client says so before it is turned on
- A file in a message is a reference to Drive, never bytes in the homeserver. Reading a message gives no access to the file
- Federation is off unless an administrator turns it on
- Does not depend on Copilot or AG-UI
- Nextcloud Talk is a reference for design, not code to copy
