# Chat

People writing to people: direct conversations, group conversations and spaces. The interface and the module are built here. M1.1 qualifies Matrix/Tuwunel behind the [Workspace search boundary](../../docs/decisions/0039-controlled-chat-search.md).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | M1, G7; its calls in R2; its voice input in V3 and V5; forwarding and chat platforms in BR1, BR3, BR7 to BR9, in the [roadmap](../../docs/roadmap.md) |
| Requirements | [Chat](../../docs/requirements-chat.md): CHAT-001 to CHAT-128, scenarios CAT-01 to CAT-66; COM-01, COM-03, COM-08, SUP-01, GLB-049; for voice input VOI-030 to VOI-034; for its calls RTC-001, RTC-005, RTC-007, RTC-008, RTC-013, RTC-014, RTC-022 ([calls, Meet and meeting records](../../docs/requirements-rtc-meet.md)); for forwarding BRG-010 to BRG-015, BRG-030 to BRG-034, BRG-052 ([chat platforms and forwarding](../../docs/requirements-chat-bridges.md)) |
| Read first | [The Chat requirements](../../docs/requirements-chat.md), [chat platforms and forwarding](../../docs/requirements-chat-bridges.md), [decision 0071](../../docs/decisions/0071-chat-bridges.md), [decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md), [decision 0026](../../docs/decisions/0026-chat-files-and-guests.md), [which Google product each part follows](../../docs/ui/references.md), [Google Chat, measured](../../docs/ui/chat.md) |
| Depends on | `platform/*`, `modules/organization`, `modules/authorization`, `modules/drive`; `modules/rtc` for calls, when it is installed; `modules/models` for voice input and transcripts, when it is installed |
| Today | Chat runs where an organization has a Matrix homeserver (Tuwunel, run apart): direct and group conversations, spaces, threads, read positions per thread, notifications, guests, history grants, Drive cards and uploads with the way back to the thread, search under the workspace's control, retention and Admin › Apps › Chat. The page reads through the Chat service ([decision 0049](../../docs/decisions/0049-chat-page-reads-through-the-service.md)). Without a homeserver Chat says it is not set up (AT-20). A new message can publish anchored mention references. With a connector task handler installed, members can pick admitted apps and follow their task states in the original thread. The state opens a task page that reads the current member's authorized view. MCP tools need a configured conversation model. Where calls are installed, a conversation starts a call and shows it as a card that follows the call ([DESIGN](DESIGN.md#calls)). Where the knowledge module is installed, messages are a source of the content index, found only by those who read them in Chat ([DESIGN](DESIGN.md#data)). The [Tuwunel provider probe](../../tests/verification/chat/README.md#recover-a-limited-room-timeline) verifies ordered catch-up after 425 messages and an edit. The SQLite paging test covers a 100,000-message conversation; the [deployment workload](../../tests/perf/chat-deployment.md) measures delivery to a browser; its latest measurements miss the release latency and throughput criteria of CHAT-120 and CHAT-121 (CAT-27). The first release ships saying so, as CHAT-128 asks, and the second phase takes the figure up with a named reference deployment and the locks of N6 ([decision 0064](../../docs/decisions/0064-load-figures-wait-for-the-second-phase.md)). The composer holds the workspace's shared voice input with the use `chat.voice`: what is said is sent as an ordinary text message, on a phone the microphone stands where Send is while the composer is empty, and its menu chooses between sending text and sending a voice message. A voice message is recorded, heard, recorded again or deleted and sent; its recording is kept in the homeserver's media store, and its transcript, made in the background through the use `chat.voiceMessage` where a speech model is chosen, becomes the message's text, which search finds ([DESIGN](DESIGN.md#voice)). Not built of it: quoting, the shorter keeping of recordings, and creating encrypted conversations. Every person has a conversation with themselves (`chat.conversation.self`, BR1), made when first opened, listed first once it holds anything and read by nobody else; `chat.recipient.search` answers the recipient picker of `platform/client-core` with Me, people and conversations, and outside targets through the `CHAT_TARGETS` port once BR2 provides it; New chat's "Find a person or conversation" is its first use ([DESIGN](DESIGN.md#the-conversation-with-oneself-and-recipients)). Forward is BR3's |

The desktop conversation contributes a permission-checked timeline to the assistant. Its summary and draft actions read the open conversation or thread on request. A suggested reply is inserted into the current member's unsent composer only after they select it. [Two-person browser qualification](../../tests/chat-assistant.spec.ts).

## Owns

- Conversations as resources of the workspace, with messages, members and rooms behind a provider
- The Chat client, with Google Chat as a layout reference and Slack as a reference for threads and unread activity
- The Chat provider and its access checks for members and roles
- The file card and the meeting card in a message; notifications and unread counts from chat
- Calls from a conversation: starting one, ringing, missed calls, the call card, on the shared calls of `modules/rtc`

## Offers to others

- The Chat contract and the provider behind it. Posting a file link requires `post` on the conversation. A text reply also requires `reply` on the thread. Voice posts can start model transcription automatically and require `spend` on `models.use`. Giving others access to the file requires `share` on the Drive file (AGP-024, AGP-025).
- `chat.conversation.*`, `chat.member.*`, `chat.message.*`, `chat.thread.*`, `chat.read.mark` and the rest of `chat.*` for the API, MCP, the command line and flows; the `chat.*` events, on a conversation or on the reader's inbox, for audit, flows, subscriptions and phone notifications (K3); scoped app grants in the [integration plan](PLAN.md#optional-integration-pilots-after-the-first-release)
- `chat.conversation.self` and `chat.recipient.search`, the conversation with oneself and the recipients a person may send to, which the shared recipient picker shows (BRG-011, BRG-012)
- `chat.voice.send` and `chat.voice.get` for voice messages, and the event `chat.message.transcribed`; the uses `chat.voice` and `chat.voiceMessage`, which Admin › Apps › AI models lists and an administrator assigns or turns off
- The subject `chat.conversation` for Drive grants, whose members the authorization service asks Chat for, with a ceiling for guests

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| M1.0 | [Verification of Matrix with Tuwunel](VERIFICATION.md) and the decision to qualify it with Workspace-controlled search | done |
| M1.1 | The provider: users, sessions, rooms, members, revocation, the event stream | done |
| M1.2 | First release: direct and group conversations, spaces, threads, unread state and notifications that open the source message, guests in direct messages and in spaces that allow them | done, without CAT-27: the deployed load test misses CHAT-120 and CHAT-121 and waits for the second phase ([decision 0064](../../docs/decisions/0064-load-figures-wait-for-the-second-phase.md)) |
| M1.3 | First release: permission-checked Drive cards, uploads into the sender's Drive, grants to a conversation, opening a file and returning to the original thread | done |
| M1.4 | Search, retention, the Admin page and meeting cards | done; a meeting card's Join waits for Meet |
| AP6 step 2a (server) | Connector mentions and app posts in threads through the Chat ports | built. Step 2b supplies the task handler |
| AP6 step 2b (client) | Task page, private grant prompt and disabled MCP entries | The completed state links to the answer in the reader's language. Automation authorizes the answer using the inputs read. The requester can open workspace consent from the task, see a refusal reason and allow or decline a tool write. Chat resolves the thread’s parent and the member’s history for Authorization. Reading one thread and replying in it ask for that thread alone, so a task's credential reads its own thread (AGP-085) |
| After the first release | Optional app grants and event subscriptions, GitHub notifications, and an agent task started by a mention | planned |
| R2 | Calls from a conversation: direct and group, ringing, the call card as a projection of the call's state (`chat.call.start`) | done. Members join a running call by being members, so there is no `chat.call.invite`; a missed call has its card, and the notifications module tells it (RTC-056) |
| BR1 | The conversation with oneself; `chat.recipient.search` for the recipient picker shared with Flows; "Find a person or conversation" in New chat (BRG-011, BRG-012) | done. [BAT-01](../../apps/api/src/chat-targets.test.ts) delivers to Me and a colleague once. The [browser cases](../../tests/chat-recipients.spec.ts) cover the picker and the source link. |
| Later | Encrypted conversations as an option; federation and bridges, where an organization wants them | planned |
| V3 | Voice input in the composer, the microphone in place of Send on a phone, voice messages with their transcripts, search by transcript, the choice between text and a voice message (VAT-04, VAT-09, VAT-11, VAT-15, VAT-17) | in review. Open: quoting a voice message waits for quoting (CHAT-014); a recording is not yet kept for less time than its message; an encrypted conversation is honoured by the composer and the voice service, and Chat has none yet ([DESIGN](DESIGN.md#open)) |
| G7 | Messages ordered by server instants, each reader's own times and day groups; notifications per recipient (GAT-27) | in review. The order is the server's position for every reader and `sentAt` the server's instant (M1); the timeline's day groups are the reader's, in the zone their settings resolved, worked out by `client/days.ts` (`days.test.ts`); notifications are rendered per reader by the notifications module (K3). No change on the server |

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

**Manual forwarding (BR3).** People and programs preview messages per recipient, send once with a stable operation and see the source attribution on native copies. The original link is only for those who may read it. Admin › Apps › Chat sets the allowed outside targets by name and byte limit. Every file remains a protected link unless a permitted user chooses a copy for an eligible app target.

The signed private Slack case exercises native and same-platform delivery. Mentions become plain names when the paired channel can resolve them. A recipient who forwards an existing copy retains its earliest source, and access to that source is checked whenever the copy is read.

**Automatic forwarding (BR7).** A space manager can enable, pause, resume or remove rules in Space settings. Each rule forwards new messages to one named destination. Members see where their space forwards. In Space settings they can inspect the people an installed Slack, Feishu or Lark app can identify in its internal destination, subject to the reader’s own access. Webhook destinations show unknown membership. Administrators supervise rules and set which sources, targets and guest conversations may send outside. In Admin, an administrator can bind a group conversation or space to a department and select departments that may forward outside. Adding colleagues leaves this binding intact. A revoked rule stops before its next delivery and tells current managers why.

**Flow messages (BR8).** A manager can preview a proposed rule in Space settings. A flow author previews each resolved message in the Send message step. Native Chat returns message IDs. Outside destinations return a task receipt, and Chat rechecks the actual destination, caller and source before a queued message leaves. Both the [API scenarios](../../apps/api/src/chat-targets.test.ts) and the [desktop flow](../../tests/flows-chat-message.spec.ts) cover the two workspace databases.

**Customize a forwarding rule (BRG-033).** Space managers open its private editable Flow from forwarding settings. The rule drains original deliveries in order before forwarding new messages with the selected Flow revision. A program can stage the same file and report that the manager must activate it in their session. Source edits, policy or membership loss and a failed outside receipt stop the affected delivery. See the [two-database handover cases](../../apps/api/src/chat-recipients.test.ts) and [outside receipt cases](../../apps/api/src/chat-targets.test.ts).

**Receiving a private Slack channel.** After an administrator enables the installation, a space manager opens **Space settings → Automatic forwarding**, selects the authorized named private Slack channel and checks **Also receive new text**. New ordinary human posts show the original Slack name and platform. A member can preview and forward the post within Chat or to a permitted Slack destination. The original attribution survives another internal forward. Replies from either side appear under the original paired message. A signed reply received first waits for its parent. When a Slack author edits or removes a post, the same Chat message changes. The newest edit wins even when callbacks arrive out of order. Removing the parent during the last channel check blocks the send. Pausing or removing the pairing stops incoming delivery. New replies after resume use the previously paired root. [Configuration and eligibility](../../connectors/slack/README.md).

**Unread summaries on Home (CHAT-031, COP-03).** In an unencrypted conversation row, choose **Ask about unread messages**, then **Summarize unread messages** in the assistant. The summary reads that member’s unread timeline and followed replies with their current history grant. It preserves read markers.
