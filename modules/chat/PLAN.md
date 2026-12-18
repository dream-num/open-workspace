# Chat: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

The first release is M1.2 and M1.3 after the provider is ready. Its acceptance path is a mention or unread reply, the original thread, the Drive workbook, and a return to the same thread. Search, meeting cards and optional integrations follow.

## CHAT-174 Read receipts

Implemented for the discuss stage. Check the independent private and shared ranges on both stores, HTTP and MCP access, opt-out and restoration after a forced setting. The browser scenario verifies the admin selection, personal switch, the position of the outgoing group count and direct check, a reader's avatar and hover card, another member opening the list from More options and a direct message gaining and losing its check. Exercise overlapping ranges, policy changes, a 10,000-member room, cursor boundaries and the mixed load in [the performance report](../../tests/perf/chat-live.md).

## M1.0: Verification

Before any product code. Try the combination in a throwaway setup and judge it against these points. Record the evidence in the [verification report](VERIFICATION.md) and record the provider design in a decision.

1. **Install.** Tuwunel runs as an optional service of its own ([decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)): a container image, or its released binary, started with the workspace by one command (a compose profile) on every platform the product supports, and reached by URL; a homeserver the company already runs can take its place. Where there is no released binary, build it from the released source
2. **Signing in.** A person signed in to the workspace has a chat session without signing in again. Choose the mechanism
3. **Leaving.** Suspending a member ends every chat session of theirs and their access to rooms. Measure how long it takes
4. **The features.** Threads, mentions, reactions, read receipts, editing and removing a message work through `matrix-js-sdk` against Tuwunel. Verify independent read positions for the main timeline and a thread, including after reconnecting on another device
5. **Losing the connection.** A client that was offline catches up, and what it sent while offline arrives once
6. **The event stream.** The provider learns what happened in rooms, for audit, flows and notifications
7. **Search** across a person's conversations, at a size that matters
8. **Backup.** The homeserver's data is saved and restored together with the workspace's. For an installation on PostgreSQL, look at a homeserver that stores there and say whether it is mature enough
9. **Size.** The SDK loads only when Chat is opened; the first script's budget holds
10. **History and guests.** A member added with none, the last N or all earlier messages reads exactly that, through the Chat service's record over rooms with visibility `joined`; a guest account can be kept from inviting, removing and changing the room, and from finding people outside its rooms

The scenarios are CAT-01 to CAT-06 of [the requirements](../../docs/requirements-chat.md#5-order-of-delivery-and-acceptance).

[Decision 0039](../../docs/decisions/0039-controlled-chat-search.md) continues with Matrix/Tuwunel and Workspace-controlled search. The workspace-database provider remains the fallback if the remaining qualification checks fail.

Can run beside: anything. It needs nothing of the platform.

## M1.1: The provider

Needs: W4, W5, W7.

1. The contracts package: the model, `ChatProvider`, the capability and event definitions
2. Users and sessions on the homeserver for members. Bind issuance and ingress authorization to current Workspace membership, and end access when a member is suspended or removed
3. Conversations and their members carried over as rooms, membership and power levels
4. The event stream into audit, flows and notifications. Checkpoint confirmed provider events and deduplicate their publication when replaying after a restart (EVT-01, EVT-02)
5. Start the optional homeserver with a supported Compose profile, or use an external one that meets the same origin restriction. Verify the allowlisted SDK ingress and its private origin
6. Exercise suspension across rooms and devices during session renewal. Test retry after a provider failure and coordinated workspace, homeserver and media recovery before release

Proves: Scenarios of its own for signing in, leaving and isolation between two organizations; AT-20 still passes without the module.

## M1.2: Conversations, threads and unread

Needs: M1.1.

1. Capture and measure Google Chat's screens, as [docs/ui/references.md](../../docs/ui/references.md) says
2. The list, timeline and composer for direct and group conversations and spaces
3. Thread replies in context, a stable link to the root and target message, and a return to the timeline position on desktop and a narrow screen
4. Independent read positions for the timeline and threads, an unread filter and a launcher count. Notify for direct messages, mentions and followed replies using the reader's settings (All, the default, None, mute, pause). Open the exact message from the notification
5. Reactions, editing and removing a message, and paging through history
6. Guests: spaces that allow guests, chosen when made; guests in direct messages; the External label; what guests cannot do; the organization's guest settings ([decision 0026](../../docs/decisions/0026-chat-files-and-guests.md))
7. History when adding people: none, the last N or all, with the organization's default, largest N and lock
8. The load test in `tests/perf` at the figures of the requirements, with its report

Proves: CAT-13, CAT-14, CAT-21 to CAT-27 and CAT-30, CAT-31, CAT-33. Two signed-in people can follow and reply to a thread. Reading the timeline leaves an unread reply in the thread. A mention opens its exact reply and reading it updates the unread mark without clearing another thread. Reconnect on a second client to check that the read position persists. Record the reference comparison in `docs/ui/`.

Can run beside: M1.3 once the contracts are merged.

## M1.3: Drive cards and returning to the thread

Needs: M1.1 and Drive sharing. The complete path is tested together with M1.2.

1. Attach a Drive file as a card. Resolve its metadata and open it under the reader's current permission. Offer an explicit Drive share action to a sender allowed to grant access: to the conversation, or to its present members
2. Upload a file from the device into the sender's Drive, in the conversation's folder, and send it as a card, with previews of images
3. Open a workbook in the Sheets editor with the internal return target from Chat. Show **Back to thread** and support browser Back. Restore the conversation, root, originating message and an unsent reply when available
4. Handle removed messages and revoked access on both sides of the return journey using the states in [the design](DESIGN.md#from-a-message-to-a-workbook-and-back)

Proves: CAT-10 to CAT-12, CAT-15 to CAT-20 and CAT-32. A teammate mentions a reader on a thread message with a workbook card. The reader follows the notification, opens the original workbook, reloads the editor and returns to the same message to reply. Exercise browser Back and draft restoration too. A second reader sees a restricted card and can open the workbook only after being granted access. Revoking Drive access blocks the file, and revoking conversation access blocks the return link.

## M1.4: Finding, keeping and meeting cards

Needs: M1.2.

1. Search authorized conversations by text, conversation, sender and date through the Workspace capability. Keep upstream search metadata inside the provider boundary. Open the exact message and thread, and restore the query on Back. See the [Google Chat search reference](../../docs/ui/chat.md#search) and [decision 0039](../../docs/decisions/0039-controlled-chat-search.md)
2. Retention by the organization's policy
3. The Admin page: whether the homeserver runs, its version and how much it stores; conversations and their members without their messages; the policy for encryption, federation and retention; when the last backup was made
4. The meeting card, which starts or joins a meeting when `modules/meet` provides that ability
5. Route built-in keyword candidates through the optional search replicas. Verify [recent events and SQL fallback on large gaps](server/search-replica.test.ts) and [provider changes and current edits](server/testing.ts) on both databases (CHAT-070, CHAT-153).
6. Batch [result assembly](server/search-controls.test.ts) and verify [attachment access](../../apps/api/src/chat-file-cards-lk3.test.ts) on both databases. Compare one and two serving APIs on the same two replicas (CHAT-070, CHAT-153).

## V3: Voice input and voice messages

Needs: V1 (the shared voice input and the voice service), M1.

1. The contract: the two uses, the voice clip of a message, `may.voiceMessage` and `voiceMessageSeconds` of a conversation, `chat.message.transcribed`
2. The provider: a recording kept in its media store, the voice message as an event other Matrix clients read, the transcript as a related event; the same in the Matrix stand-in
3. The service: `chat.voice.send` and `chat.voice.get`, the transcript in the background through `chat.voiceMessage`, the index's column on both databases (migration 114), `chat.voiceMessages`
4. The composer: the shared voice input with `chat.voice`, in place of Send on a phone, the choice between text and a voice message, the recorder; the voice message in the timeline with play and its transcript
5. Left for later steps, each under [Open](DESIGN.md#open): the shorter keeping of recordings, transcripts as tasks, Opus, voice in encrypted conversations

Proves: VAT-04, VAT-09, VAT-11, VAT-15 and VAT-17 of [the voice requirements](../../docs/requirements-voice-input.md#5-acceptance-scenarios), in `server/voice.test.ts`, `apps/api/src/chat-voice.test.ts` on both databases and `tests/chat-voice.spec.ts`. The CHAT-014 browser case covers a quoted reply in the conversation and in a thread.

## Optional integration pilots after the first release

### GitHub notifications and app events

Needs: W6 for settings, W7 and W14 for delivery, app identity and grants through K1 and W9.

1. Register apps and authorize their actions, event types and conversations as in [the design](DESIGN.md#installing-an-app-and-granting-access). Use the event registry and the existing task queue
2. Connect a GitHub App to selected repositories and a destination conversation. Verify incoming deliveries and post an approved pull request or check notification under the app identity
3. Verify the reusable subscription contract with one scoped subscriber. Deliver signed events with authorized references and stable IDs. Publish the event schemas, grants and setup instructions for another app using the same contract

Proves: CAT-50 to CAT-56. The same GitHub delivery posts once. An invalid signature, unapproved repository, unapproved destination audience or revoked grant produces no unauthorized post. Joining a conversation cannot expose private repository history to an unapproved member. A posting-only app cannot read the conversation. An authorized subscriber receives the selected event in its assigned conversation. Revoking access before a retry stops delivery, and a different organization receives nothing from that installation.

### Agent tasks in a thread

AP6 step 2a implements the server side of PEO-004, PEO-006, CHAT-064, CHAT-082, CHAT-084, CHAT-102 and CHAT-105. The HTTP and MCP scenarios in `apps/api/src/chat-mentions.testing.ts` exercise CAT-61 and the Chat refusal in CAT-65 on SQLite and PostgreSQL. The startup tests install Chat and Automation in both orders and approve the task through Identity’s consent endpoint. Chat registers thread placement for grants and dispatch. Step 2b exercises CAT-60 cancellation and the file, credential and policy checks of CAT-62 to CAT-64 and CAT-66.

Needs: App grants, W9 for user delegation and task identity, W14 for tasks, and one configured agent adapter. The pilot can use an approved existing agent runtime through that adapter.

1. Accept a structured `@workspacebot` mention from an authorized person. Start a read-only task with the selected references and a scoped credential. Use the same task contract for other adapters
2. The Chat client opens the task from its state in the originating thread. It displays the reads, private result and waiting question returned by Automation for that reader. The requester can answer or cancel. Automation serves these capabilities. The first-grant action appears only for the author.

Proves: CAT-60 to CAT-66. A permitted mention about a workbook starts one run and returns its status to the original thread. Replay, bot output and copied mention text create no additional tasks. A requester without file access cannot send its contents to the agent. Revocation before a retry prevents the agent from reading the file again. A result that the thread's audience cannot read stays in the authorized task view.

## CA1: A space's agent

Needs: M1, WA1, WA5 and AX1's port. Built against stand-ins of the keeper of appointments and of the agent's run (`server/space-agent.testing.ts`), which the identity module and Copilot replace.

- [x] The storage: the space's agent and the agent's unprompted messages on both databases (migrations 336 and 337), held to one contract with the memory store
- [x] `chat.agent.appoint`, `.get`, `.update`, `.mode.set` and `.stop` with their events; who may, the refusals with their reasons, the organization's three switches
- [x] The notices, the agent on the conversation's view, a source's name for each reader and its count for managers
- [x] The wake by a mention through `SPACE_AGENT_RUNS`, the agent's own labeled post, the ends by Chat's events and by the keeper's
- [x] The page: the header and the member list with the agent, the "AI" mark, whose it is and the mode; "Agent for this space" in the space's settings and under More options; "About this agent"; the notices in the timeline; the agent offered to mention
- [x] The scenarios in the browser, on a computer and at a phone's width (`tests/chat-space-agent.spec.ts`)

Proves: HAT-71 to HAT-74 in `server/space-agent.test.ts`, over HTTP and MCP on both databases in `apps/api/src/chat-space-agent.test.ts`, and in the browser in `tests/chat-space-agent.spec.ts`. HAT-72's last observation, the third question answered after the wait, is the managed wake of CA2.

- [x] CA9. A service identity for one space survives manager turnover, obeys the organization switch and uses shared evidence through the model queue. See [the API scenario](../../apps/api/src/chat-space-owned.test.ts).
- [x] CA10. Show ownership and mention mode before appointment, group optional settings and keep actions reachable across Google and Slack.
- [x] CA11. Show open threads under groups and spaces. Filter all threads, find replies and jump to both timelines ([#1438](https://github.com/dream-num/open-workspace/pull/1438)).
- [x] CA12. Share the name and appearance editor with Copilot, protect group profiles and keep the thread drawer and dialog aligned.

## CA2: Public answers

Needs: CA1, AX2's port (AUDIENCES, used where installed), the knowledge module's answers (KG1).

- [x] Resolved threads, frequent questions and feedback on both databases (migration 338); who answers what on the space's agent
- [x] `chat.agent.answer`: the answer from what every member may read, checked again before posting; cannot answer here; handing over; frequent questions cited
- [x] `chat.thread.resolve`, `chat.faq.list`, `chat.faq.update`, `chat.agent.feedback` with their events
- [x] Managed mode's wake: the rules before any model, the wait, the limits, the managers told
- [x] Copilot's run of the space's agent (`SPACE_AGENT_RUNS`)
- [x] The page: file cards and feedback on an answer, Disputed, Resolve, who answers what, frequent questions

Proves: HAT-75 to HAT-78 and HAT-18 in `server/answers.test.ts`, over HTTP and MCP on both databases in `apps/api/src/chat-space-answers.test.ts`, and HAT-75 and HAT-78 in the browser in `tests/chat-space-answers.spec.ts`.

## CA3: Managing the group

Needs: CA1, CA2, AX1 (`AGENT_DELEGATIONS`), AX2 (`AUDIENCES`), AP3 (`REQUESTS`).

- [x] Storage on SQLite and PostgreSQL (migration 385: `chat_pins`, `chat_welcome_pending`, `chat_agent_flags`, `chat_agent_inactive`), registered in `workspaceTables` and verified in `move.test.ts` and the repository contract tests
- [x] Batched welcomes with written rules and where to start (`chat.agent.welcome`, `WELCOME_TASK`, `chat.agents.welcomeBatchSeconds` default 600s)
- [x] Space join approval (`SpaceSettings.joinApproval`), AP3 `CONVERSATION` managers and access provider with directory-grounded manager advice (`shown.advice` hidden from requesters), and guarded `chat.join.admit`
- [x] AX2-safe duplicate thread linking and one-time off-topic space routing under `housekeeping`
- [x] Pins for people (`chat.message.pin`, `chat.message.unpin`, `chat.pin.list`) with `firstPosition` isolation, agent pin/unpin proposals on `"ask"` (or direct when `"free"`), superseded pin tidy-up, and `identity.activity.undo`
- [x] Private rule violation flags to managers only (`chat.flag.list`, `chat.flag.resolve`) and inactive member review (`chat.inactive.list`, `.scan`, `.decide` in person, `chat.agents.inactiveDays` default 90d), with permanent `never` acts enforced
- [x] Client UI: Space rules & welcome, Managed-mode rules table, Space governance panel for managers, Pinned messages side panel, join approval setting and Request to join in Browse spaces (EN + zh-CN)

Proves: HAT-79 to HAT-83 and AGH-226/AGH-227 in `server/management.test.ts`, over HTTP and MCP on SQLite and PostgreSQL with real AX1 delegations and `identity.activity.undo` in `apps/api/src/chat-space-management.test.ts`, and in Chrome at 1440×900 and 390×844 in `tests/chat-space-management.spec.ts`.

## CA5: Summaries

Needs: CA1, CA2, AX2's port (AUDIENCES, used where installed), the models module (A1), Office's documents for the decision log (T1).

- [x] A reader's catch-up at the unread line: `chat.agent.catchup`, the use `chat.catchUp` in its AI feature, the offer and the private card on the page
- [x] The digest: daily or weekly at 09:00 in the organization's zone, posted in managed mode and cut by the audience check, or sent in private to the members who ask for it; `chat.digest.set`, `.get`, `.subscribe`, `chat.digest.posted`
- [x] A thread's conclusion when it is resolved or goes quiet, or on request when mentioned
- [x] The decision log: a document of the space appended to as the agent, posted as a card that grants the conversation, kept in a worktree where review is on; `share` on `chat.message.send` and the card with its cover

Proves: HAT-88 in `server/catch-up.test.ts`, over HTTP and MCP on both databases in `apps/api/src/chat-space-summaries.test.ts`, and in the browser in `tests/chat-space-summaries.spec.ts`; HAT-89, HAT-90 and HAT-07 in `server/summaries.test.ts` and over HTTP and MCP on both databases in the same API test, HAT-89 in the browser in `tests/chat-space-digests.spec.ts`; HAT-91 in `server/decision-log.test.ts`, with Office over HTTP and MCP on both databases in `apps/api/src/chat-space-decisions.test.ts` and in the browser in `tests/chat-space-decisions.spec.ts`.

## CA6: Arranging meetings from a space

Needs: CA1, L1, R2, AX1's keeper, AX2's `AUDIENCES`.

- [x] Shared contracts and pure slot-finding/agenda helpers (`platform/core/src/space-meeting.ts`) and `SPACE_MEETING_PLANNER` port (`platform/server-core/src/space-meetings.ts`), provided by Copilot (`modules/copilot/server/space-meetings.ts`)
- [x] Storage (`chat_agent_meetings`, migration 365) on SQLite and PostgreSQL, registered in `chatTables` and `move.test.ts`
- [x] `chat.meeting.{propose,vote,confirm,get,list,minutes.post}` and `chat.meeting.*` events, mention trigger, Calendar `calendar.defaultReminderMinutes` setting, deterministic reminder and rich start-time meeting card worker tasks without ringing anyone
- [x] Minutes posted back to the originating thread once as a shared Drive card (`viewer` or `editor`), automatically via `minutes.summary.ready` (`CALLS.originOf` + `MEETING_MINUTES_SOURCE.describe`) or explicitly via `chat.meeting.minutes.post`
- [x] Chat UI (`SpaceMeeting.tsx`, `Message.tsx`, `Conversation.tsx`, EN + zh-CN messages) with Arrange meeting dialog, interactive time-slot poll, rich start-time meeting card, and shared minutes card on desktop and phone

Proves: HAT-92 to HAT-95 in `modules/chat/server/meetings.test.ts`, over HTTP and MCP on SQLite and PostgreSQL in `apps/api/src/chat-space-meetings.test.ts`, and in desktop + phone Chrome in `tests/chat-space-meetings.spec.ts`.

## MN1: mentions told after a delay

The notifications module's package ([its plan](../notifications/PLAN.md#mn1-done)); what is Chat's own:

- [x] `chat.mention.removed` declared beside `chat.mention.created`, published for each person an edit of a message no longer names
- [x] The platform's `MentionNotice` in a conversation, with `mentionMade()` after a send with a mention and after an edit
- [x] The owner's rule of 2026-12-10: the message delivered at once, only the mention's own alert held, for a name and for everyone (`chat.alert.requested`, `chat_mention_holds`, `raiseMentionAlert`); an edit that takes everyone out publishes the removal for every member
- [x] After review: a member's mute, None or pause reaches nobody else: `chat.alert.requested` (version 2) carries no `quiet`, and Chat answers `MENTION_ALERTS` when the delay ends (`apps/api/src/mention-delay.test.ts`, both databases: another member's live channel and program)
- [ ] Whether a mention is also delivered into a conversation as a message: not settled ([notifications design, "Open"](../notifications/DESIGN.md#open))

## RT1 Live delivery

For CHAT-015, CHAT-031 and CHAT-174, check a user with two ready devices, repeat after removal and deny another user's inbox. Compare the [company profiles](../../tests/perf/chat-live.md#company-profiles-and-host-placement) with one API, two colocated APIs and two physical hosts. Retain the historical 200/s workload as a separate qualification. Require all offers, successful commits and every expected recipient before interpreting latency as a capacity result.

For CHAT-015 and CHAT-174, submit overlapping marks from two devices with the same reader, plus a stale mark. Require a single published advance and failure propagation to every participant on rollback. Compare [writer placements](../../tests/perf/chat-live.md#reader-rules-and-writer-placement) with fixed foreground readers and final authorization enabled.

Compare the 50-row initial view against the visible id index and subsequent 100-row pages, including removals and membership changes during a fetch. Race a manual rewind with pending rendered marks. Test short foreground gaps, edits to a preceding message and stale cursors.

Exercise the optional foreground view through a real socket with two devices for one person. Verify fallback across gaps and reset, removal during preparation, personal activity parity, and no body in the shared event. Compare the original mixed probe with the page's incremental scheduler, with and without the view, for both empty and populated local cursors. Keep client admission failures visible in the [capacity report](../../tests/perf/chat-live.md). Require the short gate and then a 30-minute run before publishing a capacity.

Combine stale and fresh marks in a transaction. Verify personal opt-out, mandatory sharing, membership floors and rollback. Compare mixed and dedicated live processes using the same ordered prefix of company sends.

Check plain sends in different rooms with a held commit, a failed publication, a paused recipient and a retry. Verify provider retries return their initial events without consuming positions. Run focused reads and receipt paging during the [company test](../../tests/perf/chat-live.md).

Check a missing member against an existing room, a departed author, an erased author and a disabled forwarding rule. Compare cold starts and simultaneous session activity updates separately. Record skipped offers, whole-request latency and recovery alongside socket deliveries in the [load report](../../tests/perf/chat-live.md).

Verify CHAT-015 across API processes, including a retry at the minute boundary. Test mixed workload admission, actual delivery, recovery after overload and a live process losing Redis. Keep throughput and delivery latency separate. Run the challenge soak only after the short gate passes with every offer submitted.

[RT1](https://github.com/dream-num/open-workspace/issues/1359) implements the [delivery design](DESIGN.md#live-delivery-at-scale). The load target remains a separate release gate under [0064](../../docs/decisions/0064-load-figures-wait-for-the-second-phase.md).

1. Exercise local contention, rollback, unrelated organizations, mixed stores, idempotent retries and cursor order against PostgreSQL. Run the same message and reader contracts on SQLite and in memory.
2. Compare bulk decisions to single checks through removal and a failed check. Exercise audience isolation, replay before live traffic, a slow reader, unsubscribe and session revocation with and without the Rust index.
3. Build one dependency-free Wasm artifact, run its tests on Linux, Windows and macOS, and start the unconfigured server without it. Test a real three-primary Redis Cluster, including disconnect and resubscribe. Keep the compatible standalone service in the regular suite.
4. Run the [built-in probe](../../tests/perf/chat-builtin.mts) on the base and candidate. Record offered and confirmed rate, send and receipt p95, missing, duplicate and wrong-room events. Vary active readers independently of membership. Compare sparse and dense [routing](../../tests/perf/chat-routing.mts) before enabling it.
   For one conversation with 10,000 online members, compare one API with the memory bus and two APIs with Redis at the same total database pool size. Record API CPU, peak RSS, unique receipts and messages received by every member at a fixed cutoff. Compare the normal writer, shared JavaScript frames and a Rust writer after the same final permission check. The [sustained measurements](../../tests/perf/chat-live.md#one-conversation-with-10000-connected-members) track this separately from subscription routing.
5. Run the mixed probe with `CHAT_LOAD_OPEN=1` and the same offered rate, pool and active readers. Compare HTTP acknowledgement, socket event and fetched body latency, unique body counts, read marks, peak process RSS and CPU. Count a reader as drained only after its last receipt succeeds. Exercise `CHAT_LOAD_ROOMS=1` for one large room. Record active readers separately from registered members.
6. Run the [mixed company probe](../../tests/perf/chat-live.md#mixed-company-workload) with balanced and concentrated activity. Compare admission, fan-out, p95 and p99, cursor convergence, off-target deliveries and recovery independently. Confirm that a candidate hint never replaces final authorization. Run one through four API processes with 30 database slots in total, one embedded worker and an isolated Redis bus for multiple processes. Rotate the all-hands origin across nodes so a mix repeating every 100 offers cannot pin a room to one node. Count deliveries from a different API separately. Reject skipped offers, missing deliveries, resets and missing receipts even when observed latency meets the target.
7. Hold a post open across two PostgreSQL pools. Prove independent read marks progress, same-room marks wait for a post, duplicate messages wait and rollback releases the next position without a hole. Hold one reader open and check that another member of the same room can advance while a second device of the first reader waits. Race two consumers from the same token. Check large notification batches at the pause boundary on both engines. Verify a combined plain post and its alerts roll back together, a retry adds no alerts, and a pause ending at the post timestamp allows the alert.
8. Follow up the [rotating-sender sweep](../../tests/perf/chat-live.md#rotating-all-hands-posts-across-api-processes-rt1-chat-174) with isolated generators and hosts. Compare identical completed workloads at the latency target. Separate the read API and socket work in CPU profiles, measure outbox and commit waits, and count relay bytes before introducing directed socket routing. Exercise reconnect, membership removal and stale node ownership against the shared durable replay path. Only consider replacing the workspace position if a reader can resume without skipping a lower pending commit. Keep the native bitmap experiment outside the install while it accounts for so little elapsed time.
9. CAT-27 still requires the reference deployment with 100,000 historical messages, 1,000 people, two 500-member spaces and 100 sends/s. Measure visible insertion p95 within 1 s, notification p95 within 5 s, read propagation within 2 s and removal within 5 s. Repeat under a node restart and a broker interruption. Keep the release limitation until the full scenario passes.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## BR3. Forwarding one message

The preview reads a single message under its sender's current Chat membership and resolves inside and outside recipients through their owning services. A repeated recipient is previewed once. A private Drive attachment remains a link with its unchanged permissions. The preview exposes each destination's readable links or refusal. The send path revalidates each unfinished native recipient and records provenance before live delivery. Outside tasks recheck source and audience at dispatch, retain a private attempt checkpoint, and record each terminal recipient and file mode in the audit. BAT-01/08 exercise native Me, a colleague, Slack and Feishu over HTTP and MCP on SQLite and PostgreSQL without a model. BAT-02 qualifies original uploads, committed native workbooks, stale previews after an edit, policy withdrawal and private upload staging on the Slack app, with protected links unchanged for the other recipients. The forwarding dialog and its source-link visibility are covered in production Chrome on both databases.

The private Slack profile supplies durable original attribution (BRG-052). The signed-provider HTTP/MCP case in [chat-targets.test.ts](../../apps/api/src/chat-targets.test.ts) checks a member's same-platform and internal forwarding, re-forwarding, and refusal on a different platform (BRG-014). SQLite and PostgreSQL also exercise the paired native and Slack thread roots, early replies, delivery repeats, an ordered retry after HTTP 429, pause and resume, and root removal during authorization. A lost HTTP response for a paired private text post or reply is reconciled against the bot’s own marked post in that channel or thread. If the receipt remains unavailable after retry, the rule stops with an unknown outcome. Signed Slack edits and removals update their exact native original, including replies and a revision received first. Native edits and removals also reach the accepted Slack post or reply. Replays reread the current native version. File posts and other receiving platforms remain open.

A forwarded copy keeps the first message's conversation, author and time through subsequent native forwards. Each reader's access to that first message determines whether they see its link. The audit records the copy and conversation the current sender selected (BRG-015).

## BR7 automatic forwarding

- [x] Let a manager select a fixed destination and supervise active rules through Space settings and the published capabilities.
- [x] Deliver new messages in order through Matrix and the outside target queue, preserve original Drive access, and stop a revoked queued send before it reaches the endpoint.
- [x] Show members the destination in the header and notify active managers of a stopped rule. Let administrators inspect, pause and remove rules and set per-source outside policy.
- [x] Bind group conversations and spaces to a department in Admin and apply the chosen-departments policy to pending sends and file copies. [Owner decision](https://github.com/dream-num/open-workspace/issues/506#issuecomment-7252186502).

- [x] Let a source member open and page through the people the installed channel app can identify. Withhold members when the provider, saved route, source or viewer no longer permits it. The [desktop case](../../tests/chat-rule-members.spec.ts) covers deliberate keyboard access and pagination.

BAT-05 covers the published HTTP/MCP, two database adapters, actual provider-boundary revocation, and a three-account desktop scenario in [the Chat recipient suite](../../tests/chat-recipients.spec.ts).


## BR8 message previews and delivery

- [x] Preview a manager's standing rule with supplied text or a real readable source message, including its actual file links and the destination's access.
- [x] For a flow, resolve the selected text and destinations independently of the rest of the input. Prove personal and shared behavior under both adapters, including replacing a queued destination before its credential can be used.
- [x] Exercise the production flow editor and space settings, then confirm native messages through the ordinary timeline. The [desktop test](../../tests/flows-chat-message.spec.ts) exercises both before-save previews.

- [x] Open the same forwarding rule as an editable Flow, drain any accepted W14 send, and preserve both the current source manager and the original recipient’s standing audience. A later quote sends the selected name and number. Both adapters exercise a source withdrawn during the last credential read, the stopped receipt and a successful subsequent resume.

The BR3 signed mention scenario (BRG-013) verifies that a newly received private Slack post uses verified channel members’ display names as plain text. Its native and same-platform forwards have no mention recipients. The public HTTP/MCP fixture on both databases includes an out-of-roster reference, a foreign-team profile, a membership withdrawal before publication and the maximum-size post. A name too long for the remaining space uses the same neutral marker, preserving the surrounding words. [Private forwarding test](../../apps/api/src/chat-targets.test.ts)

## CA4: To-dos in a space

Needs: CA1, L2, L3, WA3. Proves HAT-84 to HAT-87 (AGH-230 to AGH-234).

1. Shared space-todo contracts and deterministic commitment/done rules in `@open-workspace/core/space-todos`, space role acts (`chat.agent.todos.{propose,remind,weekly}`), and `SPACE_TODOS` port in `@open-workspace/server-core/space-todos`. Done
2. `modules/todos` support for `chat.conversation` list grants, membership-bound space lists (`space:<conversation>`), owner-only completion on space lists, private pending proposals, and `SPACE_TODOS` implementation. Done
3. Migration `360` (`chat_agent_todo_reminders`, `chat_space_todo_prefs`, `chat_agent_todo_weekly`) on SQLite and PostgreSQL, `modules/chat/server/space-todos.ts` capabilities, events, tasks, reminder cards, and mention hook. Done
4. Chat **Tasks** side panel (`SpaceTasks.tsx`), thread reminder card (`TodoReminderCardView`), Calendar Tasks owner badge / space-list guard, EN + zh-CN messages, and administrator runbook updates. Done
5. Acceptance tests over HTTP and MCP on both databases ([chat-space-todos.test.ts](../../apps/api/src/chat-space-todos.test.ts)) and Chrome Playwright on desktop and phone ([chat-space-todos.spec.ts](../../tests/chat-space-todos.spec.ts)). Done

## CL0–CL5: Lifecycle, inline media, conversation controls and ephemeral 1:1 text chat

Needs: M1, BP33. Decision stages: `discuss` and `decide`.

- **CL0 (Requirements, design, roadmap & contracts):** Update `CHAT-043`, extend `CHAT-012`, `CHAT-040` to `CHAT-045`, `CHAT-070`, `CHAT-071`, add `CHAT-150` to `CHAT-162` and `CHAT-AT-150` to `CHAT-AT-162`, record timer defaults/references, destructive-action authorization and hold precedence in `DESIGN.md`, and add additive contracts in `modules/chat/contracts/`.
- **CL1 (Unified visibility/expiry & migration `800`):** Implement `server/lifecycle.ts`, paired SQLite/PostgreSQL migration `800` (`pinned_at`, `cleared_before_position`, `history_enabled`, `expires_at`, `unread_expires_at`, `read_triggered_at`, `has_image`, `has_video`, `has_link`, `has_file`, `ephemeral_config`, `ephemeral_ended_at`, `ephemeral_ended_by`, plus `chat_messages_expires` due-time index), update schema snapshots, and prove upgrade drill & zero-overhead ordinary path (`CHAT-AT-150`).
- **CL2 (Drag-and-drop upload & inline media):** Multi-file drag-and-drop composer queue with retry/remove, image paste, lazy image & video thumbnails, in-chat image zoom/pan/reset lightbox with keyboard/touch & focus/scroll retention, inline bubble video playback with Drive HTTP `206` Range seek, codec/non-range fallback and restricted-card protection (`CHAT-AT-151`, `CHAT-AT-152`).
- **CL3 (Classified search, pinning, personal clear & edit/delete windows):** Type filters (`text`, `image`, `video`, `link`, `file`) with bounded resumable backfill and per-reader file access, personal pinning independent of starring, server-side personal clear (`chat.conversation.clear`) across all views/devices, independent admin edit/delete switches & minute windows (enabled/unlimited defaults), plus verified mute, pause, leave and manager removal (`CHAT-AT-153` to `CHAT-AT-156`).
- **CL4 (Ordinary conversation history switch & 24h expiry):** Admin toggle policy (`chat.historyToggleAllowedBy` + `chat.historyDefaultLocked`), send-based 24-hour expiry deadline (`chat.historyOffExpiryHours`) for history-off messages, preserving accepted deadlines across `on -> off -> on` toggles (`CHAT-AT-157`).
- **CL5 (Distinct 1:1 ephemeral plain-text conversations):** Default-off admin policy and duration bounds, `chat.ephemeral.{create,timer.set,display,end}`, read-triggered `min(unreadDeadline, now + readSeconds)` atomic countdown, multi-device repeat-read invariance, early manual removal, end-for-both, server-enforced expiry with paused worker, zero leakage, batched due-time cleanup and `RETENTION_PORT` legal-hold precedence alongside untouched ordinary DM (`CHAT-AT-158` to `CHAT-AT-162`).

## CP1: Captures from the composer

- **CP1 (Screenshots and screen recordings):** The split capture button (`client/Capture.tsx`); a screenshot through the workspace's capture source, the annotator and the upload queue of CL2, with the picture on the clipboard; a screen recording kept for the page in `client/capture-recording.ts` (options, countdown, bar, review), added to the queue with its file's link on the clipboard; `chat.screenshots.enabled`, `chat.screenRecording.enabled` and `chat.screenRecording.maxSeconds`, told to the composer in a conversation's `capture`. Done ([requirements](../../docs/requirements-chat.md#42-captures-from-the-composer-screenshots-screen-recordings-and-video-messages-cp1-vm1), [decision 0096](../../docs/decisions/0096-chat-captures-beyond-google-chat.md)).
- **VM1 (Video messages):** A button beside the microphone records the sender's camera (`client/VideoMessage.tsx`) with client-core's recorder: countdown, time against the limit, Pause, Stop, review with Re-record and Send; the upload and the question of who may open it as for any file. `clip` on the message (contracts, both providers, migration 834), two settings, and the server's checks on send. Done: `tests/chat-video-message.spec.ts`, `apps/api/src/chat-video-message.test.ts` on both databases.

## Group & Space collage avatars and custom covers

Decision stage: `discuss`.

- [x] Contracts (`CHAT_CONVERSATION_AVATARS`, `collageRowPattern`, `collageMaxForSize`, `avatarUrl`, `avatarPeople`, `may.changeAvatar`, avatar timeline notice) and paired SQLite/PostgreSQL migration `833` (`chat_conversations.avatar_key`) with updated snapshots and upgrade test (`platform/database/src/chat-avatar-migration.test.ts`).
- [x] Server sanitization, blob storage (`chat-avatars`), authenticated cover serving route, recorded owner, manager and organization administrator permissions, `chat.conversation.avatar.set`/`.clear` over HTTP & MCP (`modules/chat/server/avatar.test.ts`).
- [x] Client `<ConversationAvatar>` (Option A responsive 1..9 collage + custom cover override) and `<ConversationCoverEditor>` across drawer (`24px`), header (`32px`), Home/Browse (`40px`), Change cover dialog and Space settings (`56px`), EN + zh-CN messages, verified in Chrome desktop + phone (`tests/chat-group-avatars.spec.ts`).

## Collaboration groups in Chat spaces

- [x] GRP-001, CHAT-003/004 (discuss and review). [Decision 0120](../../docs/decisions/0120-group-space-membership.md) covers opt-in linking, admission, multiple sources and exclusive sync. The two-store HTTP and MCP scenarios are in [group-spaces.test.ts](../../apps/api/src/group-spaces.test.ts). [groups-business.spec.ts](../../tests/groups-business.spec.ts) covers the two interface packs and direct and group-only accounts.
