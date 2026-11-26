# Chat: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). M1 built it with one change of course, [decision 0049](../../docs/decisions/0049-chat-page-reads-through-the-service.md): the page reads and writes through the Chat service, and `matrix-js-sdk` runs in the provider only.

The owner of the project proposed the Matrix provider on 2026-11-20. Verification determines whether Chat uses Matrix or a provider on the workspace database behind the same contract. The first release focuses on threads, unread state and Drive file cards, with the organization's guests. App notifications and agent tasks follow as optional integrations (COM-01, COM-03, COM-08, SUP-01). The requirements are [requirements-chat.md](../../docs/requirements-chat.md) (CHAT-001 to CHAT-128, scenarios CAT-01 to CAT-66); the choices on files and guests are [decision 0026](../../docs/decisions/0026-chat-files-and-guests.md).

The [M1.0 verification](VERIFICATION.md) led to [decision 0039](../../docs/decisions/0039-controlled-chat-search.md). M1.1 qualifies Matrix/Tuwunel with Workspace-controlled search and a private homeserver origin.

## Layers

| Layer | Does |
| --- | --- |
| The Chat client | Direct and group conversations, spaces, threads, file cards, and behavior that matches the rest of the workspace. It calls the Chat capabilities and hears of changes over K2 (decision 0049) |
| The Chat service | The workspace's own model of conversations, isolation between organizations, the rules, the link to files, notifications, and the capabilities for the API, MCP and flows |
| The Matrix provider | Carries accounts, sessions, members and operations over to Matrix, and hides which homeserver is used |
| `matrix-js-sdk` and Tuwunel | Sending and receiving, storing, history, relations for threads, edits and reactions, the room stream; the SDK runs in the provider |

The SDK does the homeserver's protocol: logging in, rooms, membership, sending with transaction ids, relations and the sync stream. Queueing what is sent offline and showing it before the server confirms it are the page's (decision 0049).

## Shape

`contracts/` (the model, the routes, the event definitions and the message text's marks), `server/` (the service, its capabilities, the projection of the provider's stream, search, retention and `providers/matrix.ts`, the only place that loads `matrix-js-sdk`), `client/` (the application and its Admin page).

## Contracts

A sketch of the shape, not a published interface.

```ts
interface Conversation { ref: ResourceRef; kind: "direct" | "group" | "space"; name?: string }
type ConversationRole = "member" | "manager";

interface ChatProvider {
  supports: { threads: boolean; reactions: boolean; edits: boolean; receipts: boolean; search: boolean };
  ensureUser(member: Membership): Promise<void>;
  sessionFor(context: ExecutionContext): Promise<{ homeserver: string; userId: string; deviceId: string; accessToken: string }>;
  revoke(user: Id<"user">): Promise<void>;                                  // every session of that person, at once
  createRoom(conversation: Conversation, members: { user: Id<"user">; role: ConversationRole }[]): Promise<void>;
  setMembers(conversation: ResourceRef, members: { user: Id<"user">; role: ConversationRole }[]): Promise<void>;
  send(context: ExecutionContext, conversation: ResourceRef, message: NewMessage): Promise<string>;   // for the API, MCP and flows
  events(since: string): AsyncIterable<ProviderEvent>;                      // what happened, for audit, flows and notifications
}

// Resolve visible file metadata through Drive with the reader's permission.
interface FileCard { type: "org.openworkspace.file"; resource: ResourceRef }
```

## Data

In the workspace database, in both of its forms, every row with its workspace (migrations 110 to 114, `platform/database/src/schema/chat.ts`).

- `chat_conversations` (kind, name, the provider's room id, whether it allows guests, whether it can be found, its settings) and `chat_members` (user, role, state, the first position they may read, their notification level, mute and star)
- `chat_messages`: an index of each message, by the provider's event id, with its position, thread, sender, time and whether it was edited or removed, **without its text**; `chat_mentions`, `chat_files` and `chat_reactions` beside it. A voice message's row also holds, as one JSON value (migration 114), how long its recording is, its waveform, where the provider keeps it and where its transcript stands; the transcript's words are the provider's, like every text
- `chat_reads` (the read position of the main timeline and of each thread), `chat_follows`, `chat_notifications` and `chat_pauses`
- `chat_streams` (how far the provider's stream has been read) and `chat_upload_folders` (user, conversation, the Drive folder that person's uploads to it go to)

**Messages are not here.** The homeserver is their one store, in its own database under the data directory. That is an exception to "one choice of database moves everything" ([decision 0004](../../docs/decisions/0004-postgresql.md)), and a backup has to take the homeserver's data together with the workspace's.

**One copy is, where the content index is installed.** Chat offers its messages to the knowledge module as a source (`server/knowledge.ts`, KNO-001): a message is one passage, its text in effect, found at its conversation and thread. The index keeps that text in the workspace database (KNO-052) and returns it only to someone who reads the message in Chat at that moment: an active member, from the first message they were given, not removed. A removed message leaves the index with `chat.message.removed`, retention's included, and a deleted space takes its messages with it. An administrator turns the indexing of Chat, or of one space, off in Admin › Apps › Knowledge, which removes those passages. Without the knowledge module nothing of this exists.

## How it works

- **One way in, one set of rules.** The page, the API, MCP, the command line and flows use the Chat capabilities and the execution pipeline; the homeserver has no public origin and no session is handed to a browser ([decision 0049](../../docs/decisions/0049-chat-page-reads-through-the-service.md)). The provider projects the room stream into the index once, by event id, and publishes the `chat.*` events the page hears over K2.
- **Rules go one way: from the workspace to the homeserver.** Who is in a conversation and with which role is decided in the workspace and carried over as room membership and power levels. Rooms are by invitation only, registration on the homeserver is closed, its user directory shows nobody outside the organization, and federation is off.
- **Leaving ends access there too.** The Workspace denies new sessions and cuts off active ingress requests on suspension or removal. A durable membership event drives retryable removal from rooms and revocation of provider devices. M1.1 checks the cutoff while the user renews a session and while the homeserver is unavailable.
- **Files are cards.** A message carries a reference to a file in Drive. Drive checks the reader's permission when resolving the card and opening the file (AUTH-13, COM-03). A reader without access sees a restricted card. When conversation members lack access, a sender with sharing rights can grant access explicitly through Drive: to the conversation, so that access follows its membership, or to its present members one by one (CHAT-041). A grant to the conversation is a Drive grant whose subject is the conversation; the authorization service asks Chat for its members ([decision 0026](../../docs/decisions/0026-chat-files-and-guests.md)).
- **Uploads go to Drive.** A file uploaded in Chat is stored through Drive's upload in the sender's Drive, in a folder kept for Chat with one folder per conversation, and sent as a card (CHAT-042). The homeserver's media store keeps no documents or images; the client uploads to Drive, not to the homeserver. Voice messages' recordings are the exception: they belong to their messages and are kept there, with their transcripts as the messages' text (CHAT-074). Where the sender may not own files, as a guest may not under some policies, the upload is refused with the reason.
- **End-to-end encryption is an option, off by default.** By default the homeserver can read what it stores, so search, retention, flows, audit and Copilot's context work. Where the organization's policy allows it, a conversation can be made encrypted. The server then holds only ciphertext: that conversation has no search on the server, starts no flow from what is written in it, gives Copilot nothing, and its audit says who wrote and when but not what. The client says this before encryption is turned on, and Matrix does not let it be turned off again for that conversation. It also brings keys, which a person can lose together with their history. That is why it comes after the first version.
- **Where the homeserver runs.** The optional Chat Compose profile starts a released Tuwunel image with a persistent data volume and a private listener. An organization can supply a homeserver that supports the same access boundary. Qualify the profile on each supported host before release ([decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)).
- **One homeserver, one organization.** Matrix users and directory searches share a homeserver namespace. Each organization with Chat enabled uses its own homeserver. An organization with no configured provider keeps Chat unavailable. M1.1 checks isolation with two organizations.
- **The homeserver owns its storage.** Workspace reaches Tuwunel over Matrix APIs. A coordinated backup pairs Workspace data, Tuwunel's RocksDB and media state, and the referenced file storage. The restore and storage exception require release qualification on PostgreSQL.
- **The workspace's index takes turns by organization.** Every row Chat keeps in the workspace database carries its organization, and every rule it keeps holds within one, so on PostgreSQL two organizations' transactions run at once and one organization's take turns (CAT-27). Each transaction names its organization when it begins, `repository.atomically(organization, change)`, and its lock is taken then, with every other, so two transactions never wait for each other in a cycle; a statement that reaches an organization the transaction did not name is refused ([decision 0068](../../docs/decisions/0068-chat-locks-per-organization-taken-at-start.md)).
- **Guests.** The organization's guests (W4) are accounts of its homeserver like members, so the homeserver needs nothing it does not already have. What sets them apart is the workspace's: a conversation that allows guests is marked in `chat_conversations` and in a state event of the workspace's own namespace; a guest's power level lets them post and react but not invite, remove or change the room's state; the client labels them External; the user directory shows a guest only the people they share a room with. Guests get the history the organization's settings for guests allow, none by default (CHAT-064). Guests never get Matrix's own guest access, which is off.
- **In Admin.** The module contributes a page: whether the homeserver runs, its version and how much it stores; the conversations and their members, without their messages; the policy for encryption, federation and retention; when the last backup was made. Nobody administers the homeserver or its storage by hand.
- **History for new members** (CHAT-004). Matrix decides history visibility per room and per event, not per person, so "the last N messages" is not something the homeserver can say by itself. Rooms keep visibility `joined`; when someone is added with N earlier messages, the Chat service records the first message they may see, and the client reads those messages through the Chat service, which checks the record and the workspace's rules and reads them from the homeserver as the room's administrator. "All" records the room's first message. In an encrypted room this needs the keys of those messages shared with the new member, which comes with encryption, later. The M1.0 fixture verified the 0, 20 and all-history grants. The Workspace integration remains a release check.
- **Being told.** The workspace keeps read state for each person. The main timeline and each thread have their own read position. Opening a thread marks only the replies reached in that thread. Reading the main timeline leaves unread replies in other threads available to catch up on. Plain space activity updates the unread mark. Direct messages, explicit mentions and new replies to followed threads notify the person, subject to their mute and notification settings: All, the default, or None for each conversation, and a pause for a time (CHAT-032). The workspace keeps these settings and decides who is told; the `chat.notification.created` event is what the page's notifications, and later phones' (K3), are made from. The launcher counts unread conversations once each, including conversations with unread followed threads. The server checks access to the conversation again when delivering a notification or opening its link.
- **Speaking instead of typing.** The composer has the workspace's shared voice input with the use `chat.voice`: what is said is sent as an ordinary text message, a phone's send button is a microphone while the composer is empty, and an encrypted conversation listens only on the device. Voice messages come with it. Both are described under [Voice](#voice); the shared part is [design/voice-input.md, section 8](../../docs/design/voice-input.md#8-chat), packages V3 and V5 (CHAT-074).

## Calls

Where the `rtc` module is installed, a conversation is the origin of calls (`server/calls.ts`; RTC-007, RTC-008, RTC-014, RTC-022, RTC-025). Chat names the port `CALLS` of the server core and nothing of RTC or Meet.

- **Who may join** is answered by Chat each time RTC asks: an active member of the conversation at that moment, a guest only where the conversation and the organization admit guests. Whoever started the call hosts it; being a member makes nobody a host. The answer reads `conversation` and `memberships` only, the two reads Chat's store allows inside another module's transaction.
- **Starting.** `chat.call.start` starts a call for a member: a direct message rings the other person; a group conversation or a space rings its members when they are 15 or fewer besides the caller, the number Meet's own calls ring at most, and nobody beyond that, where the card offers to join. One call runs in a conversation at a time: starting again answers the one that runs.
- **The card** is a message of the timeline that the workspace writes, as a notice is, with the id `call-<call>`: one per call, so a second start or a repeated event finds the first. It keeps the call's state as RTC's events tell it, `rtc.call.active` and `rtc.call.ended`: the server's start and end and how it ended. A page reads the card with the message; what it says depends on the state and the reader (calling, incoming, in progress, ended with its length, missed, no answer, declined, cancelled). `chat.call.changed` tells the pages.
- **Leaving the conversation** leaves its call: on `chat.member.removed` and `chat.conversation.deleted` Chat asks RTC to look at the call's participants again, which removes whoever is no longer admitted, down to the media.
- **In the page** the header's call button and a card's Join open Meet's call page (`#/meet/call/<id>`), where a call is held; Chat draws no call of its own. Ringing reaches the callee through the notifications module and Meet's pages, as for any call.
- **Without calls** `may.call` of a conversation says so, the button is not drawn and `chat.call.start` is not offered (RAT-01).
- **Calls turned off by the organization** (R8): `may.call` is refused `callsOff` with the reason the calls port gives, `chat.call.start` is `not_enabled` with it for programs, and the button is drawn disabled with the reason, as the contract says of whatever a conversation refuses. Text goes on (RAT-01).

A missed call is told by the notifications module from RTC's invitation events (RTC-056), not by Chat's own notifications. Not built: a choice between a voice and a video call, which the call itself does not distinguish: each participant turns the camera on or off.

## Voice

Built by V3 ([design/voice-input.md, section 8](../../docs/design/voice-input.md#8-chat); VOI-030 to VOI-034, CHAT-074). Chat names the models module nowhere: it declares two uses in its manifest and asks the port `MODELS` of the server core, which is absent where the models module is not installed.

- **Two uses.** `chat.voice`, interactive, is the composer's microphone; `chat.voiceMessage`, batch, writes the transcripts of voice messages. An administrator chooses each one's model in Admin › Apps › AI models and may turn either off: turning `chat.voice` off is "voice input off for Chat" (VAT-09), and Copilot's microphone, a use of its own, goes on listening.
- **Voice input sends text.** The composer mounts the shared `VoiceInput` of `platform/client-core` with the use, the conversation's people as hints, and `encrypted` where the conversation says it is. The component hands back the composer's whole text and how the person ended; the composer puts the changed stretch into its draft, so that mentions chosen before keep their places, and on "send" sends it through `chat.message.send`, the path of a typed message. Nothing in the message says it was spoken (VOI-030); the server has no part of its own in this.
- **On a phone** the microphone takes Send's place while the composer is empty and gives it back once there is text (VOI-031). Hold, slide and lock are the shared component's (VOI-012).
- **The choice.** The microphone's menu holds "The microphone sends": what was said as text, the default, or a voice message. It is kept on the device, per person and organization (`client/local.ts`), and falls back to text where voice messages may not be sent, with the reason beside it (VOI-034).
- **Recording.** `client/VoiceRecorder.tsx` records with the capture the voice input uses, 16-bit PCM at 16 kHz mono, and wraps it as a WAV file: every browser plays it and every speech model reads it, with no converter between. It shows a meter and a timer, stops at the longest recording, and lets the person listen, record again or delete before anything is sent.
- **Sending.** `chat.voice.send` takes the recording in base64 with its container, its length where the container does not say it, a waveform and the language spoken. The service checks who may post, that voice messages are on (`chat.voiceMessages`, with the reason as `may.voiceMessage` of the conversation), the container, and the length against `voiceMessageSeconds`: a WAV file's own header is believed, any other container is believed as far as its size allows, since nothing here decodes audio. The recording goes to the provider's media store as its sender (`putMedia`), and the message is an `m.audio` event with the voice flag and waveform other Matrix clients read (MSC3245, MSC1767) and an empty body.
- **Playing.** `chat.voice.get` answers the bytes to whoever reads the message, by the same rule as `chat.message.get`; the workspace's service account reads them from the provider. The page fetches them when Play is first pressed. Where the provider keeps the recording is never part of a message as a reader sees it.
- **The transcript.** Where `MODELS` says the use is ready, the message is sent with its transcript `pending` and the service asks `transcribe` after it answered, as the sender, on the batch queue, with the language and the members' names as hints. The words are written by the provider beside the message, as an event of the workspace's service account related to it by `org.openworkspace.transcript`, and the index then names that event as the one that holds the message's text, as it does for an edit, without marking the message edited. From there on the transcript is the message's text everywhere: `chat.message.get` and `.list`, the conversation's preview, search, which finds the event by its body, and the content index. `chat.message.transcribed` says how it ended: `ready`, `none` (nothing was said, or a recording the model cannot read) or `failed`. Without a model the message says `none` from the start.
- **A message like any other.** A voice message is reacted to, replied to in a thread, removed and retained as every message is. Removing it, by a person or by retention, redacts its transcript's event with it. It cannot be edited: its text is what was said.
- **The longest recording** is the models module's setting `models.voice.messageMaxSeconds`, 600 seconds as Google Chat's ten minutes, read by its name so that one number holds for the voice service and for Chat; without that module it is the same default.

## Interface

Use the Open Workspace shell and components. [Google Chat](../../docs/ui/chat.md) is the layout reference for the conversation list, timeline and composer. [Slack's threads](https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions) and [activity view](https://slack.com/help/articles/19693583638803-Get-your-work-done-from-the-Activity-view) are behavior references for replying in context and finding messages that need attention.

Opening a thread leaves the parent timeline and its scroll position in place. On a narrow screen the thread becomes its own view, with a back action to that position. A thread has a stable link to its conversation and root message. Notifications and, later, search results use the same link with the triggering reply as the message to reveal.

Search uses the same view for the global entry and the current conversation action. The latter selects the conversation before searching. The result link opens the message or thread under current permissions. Browser Back restores the previous query and filters. The [reference behavior](../../docs/ui/chat.md#search) and the [search boundary](../../docs/decisions/0039-controlled-chat-search.md) guide M1.4.

### Translation for a reader

Chat asks `translation.status.get` once for the signed-in reader. Where `message` is not ready, because no translator serves `translation.message` or Translation in Chat is off, nothing about translation is drawn: no **Translate message**, no gear and no Chat settings (CAT-46). An end-to-end encrypted conversation offers neither.

With automatic translation on (CHAT-016), the conversation names the messages it draws to `translation.message.translate` in batches of up to 50, each version of a message once, in the reader's interface language. A message the server answers as translated shows the translation in place of its text, with its mentions where the server placed them, and a text button under it, "View original (French)", which swaps to the original and reads "Show translation". The reader's own messages and those in their language show as written. A refusal of the whole request, by a policy or a budget, is said once in a banner of the conversation, and the messages show as written. Turning the setting off takes the automatic translations away and leaves those asked for by hand.

A message that is not shown translated keeps **Translate message** among its actions, with the setting on or off. Its result shows the same way, with the same button. Editing or removing the original makes the row again, without its translation. A failed request appears on the message and the reader can retry.

The gear in the bar opens **Chat settings**, laid out as Google Chat's: the sections as pills on the left, of which only Message & Media exists here, and a card holding the switch "Automatic translation" with where its value comes from. Under a lock the switch is disabled and the reason shown (CAT-45). The switch calls `translation.automatic.set`.

### From a message to a workbook and back

1. A teammate attaches a Drive workbook to a message in a thread. The card shows the title and file type to readers with access. A mention or a followed reply can notify the reader, and the notification opens the conversation, its thread and the message with the card.
2. The reader opens the card in the existing Sheets editor. Chat passes an internal return target made from the conversation, thread root and originating message IDs. Each destination resolves its own resources under the signed-in reader's permissions. The first release opens the workbook. A later card can carry a sheet or range target once the editor can resolve it reliably after edits, with the workbook as the fallback.
3. **Back to thread** and browser Back return to the originating message. Chat restores the main timeline position and any unsent reply on this device when available. The thread and the source message remain addressable after a reload. If the message is gone, Chat can open the surviving thread. If the thread is gone, it can open the conversation with an explanation. If access was revoked, it shows the normal unavailable state.

The screens to capture are in [docs/ui/references.md](../../docs/ui/references.md).

## Apps, events and agent tasks

An organization can opt into integrations after the first release. Build on the [capability pipeline](../../docs/architecture.md#7-capabilities-and-the-execution-pipeline) and [the event outbox and task queues](../../docs/decisions/0021-tasks-events-and-audit.md). Chat owns the thread and the message contract. Adapters translate events or dispatch work through those platform services (AUTH-13, AG-02, AG-08, EVT-01, EVT-02, EVT-05, EVT-06).

Publish the event schemas, the grants they require and the installation flow alongside the HTTP and MCP capabilities. An app runs as a separate service and connects through these contracts. [Slack's Events API](https://docs.slack.dev/apis/events-api/) and [app mentions](https://docs.slack.dev/reference/events/app_mention/) are references for that developer experience.

### Installing an app and granting access

An organization administrator approves an app for that organization. The installation declares its allowed actions, event types and authorized service connections. A conversation manager can enable it in a conversation they manage within the organization's grant. The app has its own identity, displayed on its posts. Its effective access is the intersection of the installation grant, the conversation grant and current resource policy. Read, post, subscribe and start a task are separate permissions. A posting grant can be given without read or subscription access. A file card still resolves through Drive.

| Event or command | Who can use it and what is shared |
| --- | --- |
| An inbound GitHub or other provider event | A verified installation can send selected event types from approved sources. Its mapping fixes the destination conversation. It can post there with a posting grant. |
| A message posted, edited or removed | A registered subscriber needs the event grant and read access to that conversation. Deliver the versioned event type and authorized references. The app fetches permitted content through the API. Read positions and personal notification settings stay private to the person. |
| An app is mentioned | Deliver only to the specifically mentioned app in a conversation where it is enabled. The trigger is a new human message with a structured mention of the installed app's ID. Forwarded, edited or lookalike text does not start a task. |
| A task changes state | A permitted worker can update its own task. Its origin thread can show a linked status card when the app still has permission to post there. Task data and output are opened under the reader's own permissions. |

Check grants and resource permissions when an event is queued and again before delivery, including retries. Revoking the grant stops pending deliveries under it. App message events and mention triggers are available in unencrypted conversations. Use versioned events with authorized references and signed deliveries for external subscribers. Give each delivery a stable event ID for deduplication. Use the existing queues and causation chain to suppress duplicate work and keep app replies or task updates from starting the same automation again. Record the installation, actor, destination, outcome and task ID where present in the audit trail.

### GitHub notifications

Start with a [GitHub App webhook](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks). Each mapping names an installation, approved repositories, selected event types or actions and a destination conversation. Verify `X-Hub-Signature-256` against the raw input, check the installation and mapping, and accept each `X-GitHub-Delivery` only once for that installation. Acknowledge after durable acceptance and post asynchronously as the GitHub app. Start with pull requests opened or merged and completed checks that failed. Cards show an authorized summary and a link to GitHub. Post private repository details only where the conversation's membership and history visibility enforce the approved audience. If that audience cannot be enforced, skip the notification. A private deployment can receive external deliveries through a configured relay or a webhook endpoint reachable by GitHub.

### A task from `@workspacebot`

1. A person mentions `@workspacebot` in a thread and asks it to summarize a linked workbook. A mention in the main timeline uses that message as the thread root. The adapter checks that the member may start the selected task there. Context starts with the request and selected resource references. The adapter fetches additional allowed context on demand.
2. Create one durable task for the mention and installation. The worker acts under the requester's delegation, narrowed by the approved tools and resource grants. Check that delegation again when the task runs, retries or resumes, and on each data access. An external agent connects through an adapter and may use authorized HTTP or MCP tools with a task-scoped credential. Check that organization policy allows the selected context to go to that agent. The app posts status as `@workspacebot` under its own conversation grant.
3. Show queued, running, waiting for input, completed, failed or cancelled in the original thread, with a link to the authorized task view. The requester can cancel there. A result derived from restricted material belongs in that view. Posting a result to the thread is a separate sharing action that checks its audience. The pilot runs one read-only task. A later coding agent can use the same entry. Changes such as opening a pull request need a separately granted capability, access to the repository and any approval required by organization policy.

An automated GitHub notification uses the app's scoped identity. A person starting an agent task uses their own narrowed delegation. Chat can deliver human messages and resolve file cards without an agent adapter, Copilot or AG-UI.

### Connector mentions and app posts (AP6 step 2a)

Chat reads member names from membership profiles, group and agent names from the reader's directory, and connector names from the reader's current admission. A picker sends a reference to the conversation with a UTF-16 range. Chat attaches the new message ID as its anchor. Reusing a reference anchored in another message leaves its text in the draft. When displaying a renamed entry, Chat recalculates the ranges of the names that follow it. Translation returns the same references at their positions in the translated text.

The send path and Matrix recovery use the same projection transaction. It records the message, the usual Chat notices and one `chat.mention.created` per distinct pick. The event and the personal notification share the conversation and message anchor that the bell uses for deduplication. Only a new human-authored draft carries proof of its picks, bound to the sender, room and contents with the homeserver's JWT key. Recovery after rotation of that key can still index an earlier message, but cannot authenticate picks awaiting projection.

Chat uses `MENTIONABLE` only while `MENTION_TASKS` is installed. The conversation picker, draft validation and outbox handoff check the workspace, person and Chat place. Guests and encrypted conversations cannot use connector mentions. Delivery rechecks the requester's membership, readable root and current admission. A handler must deduplicate a retried handoff by workspace, message and connector.

`CHAT_POSTS` rechecks admission for every post and state change, including a retry. Matrix carries these replies through the workspace service account. Chat identifies the author by connector ID and keeps the requester for audit. Migration 235 stores this attribution and the task state on both databases. A task's state updates the same reply in its original thread. The requester can cancel an active task through `workspace.task.cancel`. The audit records the app, requester, destination, task and outcome.

### The task page (AP6 step 2b)

A state message links to `#/chat/<conversation>/task/<task>`. The page calls `automation.mentiontask.get` as the signed-in reader and checks the returned conversation before drawing it. Every member can see the state. Automation authorizes and projects the actual reads, withheld answer and waiting question for that reader. Chat displays the returned text literally. The requester can answer a waiting question through `automation.mentiontask.answer` and request cancellation through `workspace.task.cancel`. Opening the conversation, switching accounts and live updates each read the appropriate view again.

An ordinary input request takes a text reply, even when the agent supplies no question text. A request to write outside the workspace uses Copilot's pending approval instead. Chat and Automation share the reader projection and answer schemas in `platform/core/src/mention-task.ts`. The requester sends the task id, the approval id exposed in that view and an explicit `allow` boolean. Automation forwards the decision through `AGENT_RUNS.answer` and Copilot checks the live approval. A text reply cannot approve a tool call.

During a first grant the thread shows the author a link to the workspace consent page supplied by the authorized task view. The task service owns private delivery and the consent request. For a mentioned MCP tool the picker checks the caller's catalog availability for `copilot.run.start`, which uses the same conversation model as a mentioned tool. The second line of a disabled entry gives the reason. Automation enforces the same availability when resolving a picked id.

## Open

The [verification report](VERIFICATION.md#remaining-release-gates) carries the open deployment and integration checks. M1.1 settles session issuance, the allowed SDK operations, the cutoff across active streams and renewal, and coordinated backup and restore. M1.4 qualifies full search and history authorization with production data sizes.

At the agent pilot, verify which runtime or connector can run the scoped task, report progress and cancel. Before adding spreadsheet range links, verify which Office references still resolve after a sheet is renamed or its rows move.

Left open by M1, each reversible, for the owner:

- **Where the page reads.** [Decision 0049](../../docs/decisions/0049-chat-page-reads-through-the-service.md) puts the page behind the Chat service instead of an SDK ingress. If the owner wants the SDK in the page, the timeline can move to it behind the same capabilities.
- **Tested against a stand-in.** The end-to-end tests start the pinned Tuwunel release (`tests/support/matrix.mjs`) where it can be fetched from GitHub; where it cannot, as on the machine M1 was built on, they use the Matrix stand-in of `tests/support/matrix-homeserver.mjs`, which answers the client-server calls the provider makes. The provider has not yet been run against Tuwunel itself: JWT login, `/search` and relations are the calls to check first.
- **G7.** The timeline's days are worked out by `client/days.ts` from the reader's resolved zone, falling back to the device's where the page has none; the order stays the server's positions. Chat's notifications are rendered per reader by the notifications module. Chat's provider does not declare regional abilities yet (GLB-054): the homeserver is the organization's own and keeps server instants.
- **Positions.** The order of messages is the order the projection sees them from the room stream and from the sender's own posts, by a counter per organization. The homeserver's own order (its stream ordering) is not used; two messages sent at the same instant from two servers of a cluster may be numbered in either order.
- **The people picker.** Choosing people is a plain picker over `organization.member.list` (`modules/chat/client/people.ts`), one function to swap for the shared PeoplePicker PE1 is building in `platform/client-core`.
- **The Share dialog** names a grant to a conversation "Members of a conversation", without the conversation's name, which Drive cannot read; a module could later give the authorization service a label for its subjects.
- **Meeting cards** are sent and shown; their Join waits, disabled with the reason, until `modules/meet` is built.
- **App grants and task execution** belong to the optional pilots. Step 2a provides the mention handoff and the internal posting port. Step 2b supplies the task handler, its credential and cancellation.
- **Search's continuation** is sealed with a key made when the server starts, so a continuation does not survive a restart or move between servers of a cluster; the client asks again from the start.
- **Where a recording is kept.** The brief for V3 asked that recordings go through the storage Chat already uses for files, and not a second store. The documents settle the other way: a recording is kept in the provider's media store and not in Drive ([decision 0026](../../docs/decisions/0026-chat-files-and-guests.md), CHAT-074, VOI-033), and that is what was built, behind `putMedia` and `media` of `ChatProvider`. If the owner wants recordings in Drive after all, those two functions are what would answer from Drive, and the decision would need a successor.
- **Removing a recording.** A removed or retained voice message loses its event and its transcript; its bytes stay in the homeserver's media store, because the Matrix client-server API has no call that removes media. Tuwunel removes media by an administrator's command or by its own retention. Until the provider has a way, "removed with it" (VOI-033) holds for what a person can reach, not for the store, and `chat.voiceRecordingDays`, the shorter keeping of recordings, is not built.
- **Recordings are WAV.** The voice design names Opus from `MediaRecorder`. The models module transcribes 16-bit PCM and PCM WAV and refuses compressed audio, and no converter may be added to the install (decision 0016), so the page records PCM as WAV: 32 KB a second, 19 MB for ten minutes, under Tuwunel's default request size of 20 MiB. `chat.voice.send` takes Ogg, WebM, MP4 and MP3 as well, which are kept and played and get no transcript today. Opus becomes possible when the models module passes a compressed file to an engine or a converter service exists.
- **Encrypted conversations.** Chat has none yet. `ConversationView.encrypted` reflects the stored flag and the connector admission check honours it. In the page, the composer honours it: it asks the voice input with `encrypted`, which the voice service answers with the device's engine or a refusal (VAT-11), and it does not offer voice messages there, since a recording and a transcript made on the sender's device need the client that encrypts. The step that builds encrypted conversations sets the field and builds that part.
- **A transcript is made by the process that took the message.** It is not a task of the queue, so a server stopped between the message and its transcript leaves the transcript `pending`; nothing asks again. A task per transcript, or a capability to ask again, would close it.
- **Voice messages without a speech model.** The voice design gives `chat.voiceMessages` the default "on where a speech model is configured". Built: on unless turned off, and a message without a model is its recording alone. Whether a recording that search cannot find should be sent at all is the owner's choice.
- **Quoting** a message is CHAT-014, not built, so a voice message is replied to in a thread and not quoted (VAT-17).
- **A mark on a spoken message**, which VOI-030 lets a person turn on, is not built: a spoken message carries nothing.
- **Voice messages do not wait offline.** A typed message written offline is kept on the device and sent later; a recording is megabytes and is not: a failed send leaves it in the recorder, to be sent again or deleted.
- **Not compared on a screen.** The recorder and the voice message follow the measures of Google Chat's composer already recorded and the interface pack's tokens ([docs/ui/chat.md](../../docs/ui/chat.md#voice-messages)); Google Chat's recording and its voice message bubble were not read.
- **Media on Tuwunel.** The upload and the authenticated download of the recording were run against the Matrix stand-in only, like the rest of the provider.
- **Retention** redacts a message on the homeserver and deletes its row from the index, mentions, files and reactions included; it does not yet keep a record of what was removed for discovery (CHAT-071).
