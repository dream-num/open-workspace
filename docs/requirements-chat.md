# Open Workspace supplementary requirements: Chat

Version: 1.9
Date: 2026-12-16
Main document: [Open Workspace architecture requirements](requirements.md) v1.2
For: product, front end and back end, the Chat module, Drive and Office, identity and organizations, integrations and agents, testing

Written in English from the owner's draft of 2026-11-21, which was in Chinese, and completed with the owner's answers of the same day: a file uploaded from a device is kept in the sender's Drive and sent as a card, and the first release admits the organization's guests. The draft's own order and acceptance are kept; what it left open is filled in here and marked as a proposal where the owner has not decided. The design is [modules/chat/DESIGN.md](../modules/chat/DESIGN.md), the steps [modules/chat/PLAN.md](../modules/chat/PLAN.md), and the choices with alternatives [decision 0006](decisions/0006-chat-and-meet-built-here.md) and [decision 0026](decisions/0026-chat-files-and-guests.md).

Version 1.1, of the same day, records the owner's further answers: a person added to a conversation brings in as many earlier messages as the one adding chooses, within what the organization's administrators set; the figures of section 4 hold, as settings administrators control where they are limits, and are proven by load tests; a file can be granted to a conversation from the first release.

Version 1.2, of 2026-11-23, adds CHAT-016 with CAT-44 to CAT-46 from the owner's statements of that day, made after Google Chat was read with a second account writing in another language ([ui/chat.md](ui/chat.md#with-a-second-person-measured-on-2026-11-23)): translation in Chat is automatic, as Google's is, off by default, and set by the deployment's administrators, an organization's administrators and each person; a reader can still translate one message by hand; an administrator chooses the translator, which may be a model, and without one nothing is offered ([decision 0053](decisions/0053-automatic-translation-and-dedicated-services.md)).

Version 1.3, of 2026-12-08, adds CHAT-112 to CHAT-117 with CHAT-AT-112 to CHAT-AT-117 for organization-configured message recall: an organization chooses between Google Chat's unlimited removal (default) and time-limited recall with a notice, client-only re-edit, notification withdrawal, bridged-platform propagation, retention and legal-hold preservation, and content-free audit.

Version 1.4, of 2026-12-09, extends CHAT-012, CHAT-040 to CHAT-045, CHAT-070 and CHAT-071, updates CHAT-043 for in-chat image zoom and inline bubble video playback, and adds CHAT-150 to CHAT-162 with CHAT-AT-150 to CHAT-AT-162 (work packages CL0–CL5; decision stages `discuss` and `decide`): unified message visibility and expiry, multi-file drag-and-drop composer uploads, classified search, personal conversation pinning and server-side personal history clear, independent administrator switches and age windows for editing and deleting own messages, history-off 24-hour send-based deadlines, and distinct one-to-one ephemeral plain-text conversations with read-triggered countdowns and legal-hold precedence.

Version 1.5, of 2026-12-10, adds CAP-001, CAP-004 and CHAT-163 to CHAT-173 with CHAT-AT-163, CHAT-AT-168 and CHAT-AT-169 (work packages CP1 and VM1; [decision 0096](decisions/0096-chat-captures-beyond-google-chat.md)): one capture source shared with Meet, screenshots with an annotator, screen recordings and video messages from the composer, their settings, and what a capture leaves in the composer and on the clipboard.

Version 1.6, of 2026-12-11, builds CHAT-166 (work package VM1) and adds CHAT-AT-166: the video message is recorded from its own button beside the microphone, whose menu already chooses between dictation and a voice message; the dialog, the clip, the two settings and the server's checks are as CHAT-166 says.

Version 1.7 adds CHAT-174 for the owner's read receipt controls, direct check mark and group reader list at the `discuss` stage.

Version 1.8 updates CHAT-172 at the owner’s request. Upload from device and Add from Drive appear only in the Add menu.

Version 1.9 adds preview before sending to CHAT-151 and moves the image editing action into the preview in CHAT-164.

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. Goal and scope

Open Workspace Chat gives a team direct messages, group conversations and spaces. The first release is built around one complete path through the work: a person is notified, reaches the exact message being discussed, opens the workbook it is about, and comes back to the same message to answer.

| Stage | Delivers |
| --- | --- |
| Verification of the message provider | Whether Matrix (`matrix-js-sdk` with Tuwunel) carries Chat, or a provider on the workspace database behind the same contract (CHAT-110) |
| First release | Conversations, threads, unread state and notifications, Drive file cards and uploads into Drive, the return from a file to its thread, guests |
| After the first release | Search, retention, the Admin page, meeting cards |
| Apps and events | Installing apps, their grants and event subscriptions, proven first with GitHub notifications |
| Agent tasks | A request to `@workspacebot` in a thread handed to an agent as an authorized task |

Not in scope here: calls in Chat and Meet ([requirements-rtc-meet.md](requirements-rtc-meet.md)); voice input and voice messages ([requirements-voice-input.md](requirements-voice-input.md)); federation with other organizations' servers; bridges to other chat products, which are [requirements-chat-bridges.md](requirements-chat-bridges.md); end-to-end encrypted conversations, an option after the first release (DESIGN). They must not be ruled out.

| Term | Meaning |
| --- | --- |
| Conversation | A direct message (two people), a group conversation (a few people, no name) or a space (named, with managers and settings) |
| Main timeline | The messages of a conversation that are not replies in a thread |
| Thread | The replies to one message, its root |
| Read position | How far a person has read, kept separately for the main timeline and for each thread |
| Following a thread | Being notified of its new replies |
| Card | A message's reference to a Drive file, resolved for each reader by Drive |
| Return target | The conversation, thread root and message a file was opened from, carried inside the workspace |
| Guest | A person outside the company with a guest membership in the organization (W4), who signs in as the identity module admits them |
| App | A program with an identity of its own, installed in the organization and enabled in conversations |
| Task | Work an agent does for a person, started from a thread, with its own state and record (AG-04) |

## 2. The references

Measured and compared when built, by [ui/references.md](ui/references.md) and [ui/chat.md](ui/chat.md). Where they and these requirements differ, these requirements govern.

| Product | What we take | Where we differ |
| --- | --- | --- |
| Google Chat, in-line threads | Reply in thread from any message, the thread panel beside the conversation, replies and their unread count under the root, avatars of who replied, Follow and Unfollow, the list of threads with "Mentions me" and "Following", notification levels All, Following and None | |
| Google Chat, files | A Drive file inserted in a message, the warning when someone cannot open it and the offer to grant access; sharing a file with a space, so that access follows membership; a list of a conversation's files | Google Chat keeps an uploaded file in Chat; here it goes to the sender's Drive (decision 0026) |
| Google Chat, people from outside | Guests marked "External" wherever they appear; guests only in direct messages and in spaces that allow them; guests cannot add members, rename a space or add apps; administrators decide who may invite guests and from which domains | Guests are the organization's guests (W4); people from other organizations through federation come later |
| Google Chat, history | Whether people added to a space read the messages from before they joined | Set by the space within the organization's policy |
| Slack, threads and Activity | Replying in context without losing one's place; one view of what needs attention | |

## 3. Requirements

### 3.1 Conversations and members

**CHAT-001 P0 Three kinds of conversation, one set of abilities**
Direct messages, group conversations and spaces share messages, threads, mentions, reactions, editing, removing and paging through history. A space has a name, a description, managers and settings; a group conversation can be made a space.

**CHAT-002 P0 The workspace decides who is in a conversation**
Every conversation is a resource of the workspace, registered with the authorization service (AUTH-13). Who belongs and with which role is decided in the workspace and carried over to the message provider, never the other way round. A message or a mention grants nothing on any other resource (MOD-05, COM-03).

**CHAT-003 P0 Roles in a space**
A space has members and managers. Managers add and remove members, change the space's name, description and settings, remove anyone's messages and enable apps within the organization's grant (CHAT-080). A space's settings say whether members may add others and whether they may mention everyone. A space without a manager gets one: the earliest member who is not a guest, or an administrator.

**CHAT-004 P0 History for new members**
Whoever adds people to a group conversation or a space chooses how much of what was written before they see: none, the last N messages, or all of it. The organization's administrators set the default and the largest N, may lock the choice, and set them apart for guests (CHAT-064). The choice is made per addition and shown in the conversation ("Mei was added and can see the last 50 messages"); what a person was given is not taken back when the setting changes later. Direct messages have no one to add.

**CHAT-005 P0 Leaving ends access**
Removing someone from a conversation, suspending them or ending their membership ends their access to it: no new messages reach their devices within 5 seconds, its links and notifications refuse them at the next try, and its files stay reachable only through access they hold in Drive.

**CHAT-006 P1 Finding spaces**
A space may be discoverable to the organization's members, who can preview and join it. A space that allows guests cannot be discoverable.

### 3.2 Messages

**CHAT-010 P0 Writing and sending**
Text with simple formatting (bold, italic, strike, code, lists, links), emoji, mentions of people and, where the space allows it, of everyone. A message shows at once as sending, then as sent, or as failed with a way to try again; what was written offline is sent once when the connection returns. Messages are ordered by the server's time and shown in each reader's time zone, grouped by day (G7).

**CHAT-011 P0 Mentions are references**
A mention names a person or an app by id, not by the text that shows it. Notifications, following and app triggers read the reference; text that only looks like a mention does nothing.

**CHAT-012 P0 Reactions, editing and removing**
People react with emoji. The author edits a message, which then says it was edited; the author or a manager removes it, which leaves "message removed" in its place so that a thread under it stays readable. Organization administrators may independently enable or disable author editing and author deletion and configure separate age windows (preserving enabled, unlimited defaults; CHAT-156); space managers and administrators retain window-free moderation. An organization's retention and audit rules decide what is kept of an edited or removed message (CHAT-071).

**CHAT-013 P0 Every message has a link**
A link names the conversation, the thread's root where there is one, and the message. Opening it checks access now; without access it says so and shows nothing of the message.

**CHAT-014 P1 More in a message**
Quoting a message, previews of links where the organization allows them, a message pinned in a space, presence and typing where the organization turns them on.

**CHAT-015 P0 Safe content**
Formatting is rendered from a fixed set, never as HTML from the sender. Links show their destination. The organization may block file types and set the largest message and upload (CHAT-042). Sending is rate-limited per person and per app.

**CHAT-016 P1 Automatic translation**
A reader can have messages written in another language shown in their own. It is one setting, off by default, which the deployment's administrators, an organization's administrators and each person set, each within what the level above allows (CFG-04). While it is on, such a message shows translated, with a control under it that shows the original and names its language. A reader can also translate one message by hand from its actions, whether the setting is on or off. Only that reader sees a translation, and the message as posted never changes (GLB-006). Previews in lists and in notifications stay as written. An administrator chooses the translator, a model or a translation service ([design/models.md](design/models.md#8-translation)); where none is configured, neither the action nor the setting is shown.

### 3.3 Threads

**CHAT-020 P0 Replying in a thread**
Anyone who can post may reply to any message in a thread. On a computer, the thread opens in a panel beside the main timeline, which keeps its scroll position; on a narrow screen it is a view of its own with Back to that position. Closing the thread returns to where the person was reading.

**CHAT-021 P0 A thread shows its state under its root**
The number of replies, the avatars of who replied, and the number of replies unread by this reader.

**CHAT-022 P0 Following**
The root's author, whoever replies and whoever is mentioned in a thread follow it. Anyone can follow or unfollow. A list of threads in the conversation, and across conversations, can be filtered to those that mention the person and those they follow.

**CHAT-023 P0 Thread links**
A thread has a link of its own (conversation and root), and a reply has one inside it (CHAT-013).

### 3.4 Unread and notifications

**CHAT-030 P0 Read positions**
Each person has a read position for the main timeline and one for each thread. Reading the main timeline leaves unread replies in threads unread; opening a thread marks read only the replies reached there. Read positions follow the person to their other devices within 2 seconds and survive a reconnect.

**CHAT-174 P0 Shared read receipts**

The organization follows personal choices by default. Each person's choice starts on. An administrator may require sharing or turn it off for everyone. The personal switch shows the effective value and the reason when locked. Restoring personal choice restores the saved preference. For right-aligned outgoing messages a circle sits at the lower left of the bubble. It shows a check when a direct recipient shares a receipt or the shared reader count for a group or space. Clicking the count opens a paged list of avatars and names with person cards on hover or focus. Anyone allowed to read that group message can open the list through More options. The author is excluded. Private read positions and unread counts remain private.

**CHAT-031 P0 Unread marks and counts**
A conversation with unread messages in its main timeline is marked unread; one where only a followed thread has unread replies shows a thread badge; a mention shows a mention badge. The conversation list can show only unread conversations. The app's count in the launcher counts conversations, each once, including those with only unread followed threads.

**CHAT-032 P0 What notifies**
Direct messages, mentions of the person, and new replies to threads they follow notify; other messages in a space only mark it unread. Each conversation can be set to All (every message, every thread), the default (mentions and followed threads) or None (nothing, a mention still marked). A conversation can be muted, and a person can pause notifications for a time.

**CHAT-033 P0 How a notification arrives**
In the open page at once (K2), in the browser's notifications where the person allowed them, on a phone by push once K3 is built. It is written in the recipient's language and time zone. A setting decides whether a notification shows the message's text or only who wrote where; push carries no text by default.

**CHAT-034 P0 A notification opens the exact message**
Opening a notification shows the conversation, opens the thread, and scrolls to the message that caused it. Access is checked when a notification is sent and again when it is opened; one that can no longer be opened says so and shows nothing more.

### 3.5 Files

**CHAT-040 P0 Drive files as cards**
A member picks a Drive file and sends it as a card. The card keeps a reference only. Drive resolves its title, type, icon and how it opens for each reader under their current access; a reader without access sees a restricted card, which offers to ask for access where Drive allows requests. Deleting the message does not touch the file; a file deleted or moved to the trash leaves a card that says so.

**CHAT-041 P0 Access, decided by the sender, through Drive**
Before a card is sent, the sender is told how many of the conversation's members cannot open the file. A sender who may share the file can grant access then: to the conversation, so that access follows its membership and ends for whoever leaves it, or to its present members one by one, with the role they choose. The grant is a Drive grant, under the file's settings and the organization's policy, shown in the file's Share dialog and recorded as sharing. Sending without granting is allowed, and the card says who cannot open it.

**CHAT-042 P0 Files from a device go to Drive**
A file uploaded in Chat, from a computer or a phone, by picking, dropping one or more files onto the composer, or pasting an image, shares the Drive upload, quota, sharing and send path: it is stored in the sender's Drive, in a folder kept for Chat with one folder per conversation, owned by the sender, stays queued in the composer (with retry on failure or removal) until Send, and is sent as a card. The step of CHAT-041 follows, offering the conversation as viewers by default. Drive's limits on size and type apply; a failed upload sends nothing. Images and videos generate lazy thumbnails and show previews in the message only to readers who can open them. Where the organization's policy does not let someone own files, guests included, they cannot upload and are told why.

**CHAT-043 P0 Opening a file and coming back**
An authorized reader opens an uploaded image directly in Chat's zoom/pan lightbox (with reset, keyboard and touch support, retaining timeline scroll and focus) and plays and seeks an uploaded video inline inside its message bubble using HTTP byte ranges, without navigating away (CHAT-152). Every other card opens the file in the workspace's own editor or viewer: a workbook in Sheets, a document in Docs, a presentation in Slides, and any other non-editor file in Drive's viewer. Navigation carries the return target, which stays inside the workspace and grants nothing. The editor shows **Back to thread**; the browser's Back works for a file opened straight from a card; after the editor is reloaded, Back to thread still finds the message. Chat restores the reading position and any unsent reply where this device still has them.

**CHAT-044 P0 When something is gone**
Returning to a removed message opens its thread; to a removed thread, the conversation, with the reason. Access to the file taken away shows the file's restricted state (revealing no preview or filename); access to the conversation taken away shows the conversation's. None shows content that the person can no longer read.

**CHAT-045 P1 The files of a conversation**
A list of the files sent in a conversation, each resolved for the reader under their current access and personal clear position (CHAT-155), each linked to the message that sent it.

**CHAT-046 P1 A sheet or a range**
A card can point at a sheet or a range of a workbook once the editor resolves such a reference reliably after the sheet is renamed or rows move; when it cannot, the workbook opens.

### 3.6 Guests

**CHAT-060 P0 Who a guest is**
A guest is the organization's guest (W4): a person outside the company with a guest membership, signed in as the identity module admits them. Chat admits no other outsider in the first release: federation with other organizations' servers and bridges come later.

**CHAT-061 P0 The organization decides**
Settings say whether guests may use Chat at all; who may add a guest to a conversation (no one, space managers, members) and from which domains, within the organization's policy for sharing outside; whether a guest may start a direct message with a member; whether guests may create spaces (default: no).

**CHAT-062 P0 Where guests can be**
In direct messages, and in spaces that allow guests. Whether a space allows guests is chosen when it is made, by a member allowed to, and can be turned off only while no guest remains in it. A group conversation that is not a space has no guests.

**CHAT-063 P0 Guests are marked**
A guest carries an "External" label wherever their name appears; a conversation with guests says so in the list and at its top. Sending a file to a conversation with guests shows an "External" warning before the grant of CHAT-041.

**CHAT-064 P0 What a guest cannot do**
Add or remove members, rename a space or change its settings, enable or remove apps, mention everyone, start an agent task, browse or join spaces, or see more of the organization's directory than the members of their own conversations. Everything else in a conversation works for them as for members. For a guest, the history the one adding may give follows the organization's settings for guests (CHAT-004): none by default.

**CHAT-065 P0 Guests and files**
A card resolves for a guest under the organization's guest policy: the highest role a guest may hold, whether a guest may download or copy (design/permissions.md). A grant to a conversation never gives a guest more than that policy allows.

**CHAT-066 P0 When guests are turned off**
Ending a guest's membership ends their access as CHAT-005 says. Turning guests off for the organization ends every guest's access to Chat; the conversations and their messages stay for the members.

### 3.7 After the first release: search, retention, Admin, meetings

**CHAT-070 P1 Search**
Searching the conversations a person can read, by text, content type (`text`, `image`, `video`, `link`, `file`; type-only browsing or combined with keyword), conversation, sender and date, with results that open the message in its thread and appear at most once per matching message (CHAT-153). Results are checked as lists are (AUTH-09), respecting each reader's history grant, personal clear position (CHAT-155), expiry state and per-reader file access, and excluding ephemeral conversations (CHAT-161). A guest searches only their own conversations.

**CHAT-071 P1 Retention**
How long messages are kept, by the organization, separately for direct messages and spaces, and whether people may turn history off for a conversation. Messages accepted while a conversation's history is off receive a send-based expiry deadline (24 hours by default, referencing [Google Chat history](https://support.google.com/chat/answer/7664687?hl=en); CHAT-157). Legal holds and keep rules through `RETENTION_PORT` always take precedence over automatic expiry and ephemeral purge while expired participant views still respect expiry (CHAT-162). Holds for legal reasons and export for discovery are P2.

**CHAT-072 P1 The Admin page**
Whether the message provider runs, its version and how much it stores; the conversations and their members, without their messages; the settings for guests, history, retention, encryption and federation; when the last backup was made. An administrator can remove a member from a space, give a space a manager and delete a space, each audited.

**CHAT-073 P1 Meeting cards**
A meeting card starts or joins a meeting when Meet provides that; calls from a conversation are in the RTC supplement.

**CHAT-074 P0 Voice**
Voice input in the composer and voice messages, by [requirements-voice-input.md](requirements-voice-input.md) (VOI-030 to VOI-034), built in package V3 on top of the first release. A voice message's recording is kept with the message in the provider's media store; its transcript is the message's text, which search finds and agents and programs read through Chat's capabilities by conversation, under the caller's access.

### 3.8 Apps, events and authorization

**CHAT-080 P1 Installing an app**
An organization administrator approves an app for the organization, with the actions, event types and service connections it may use. A space's manager enables it in a space they manage, within that approval. The app has its own identity, shown with an "App" label on everything it posts. It asks separately to read, to post, to subscribe to events and to start tasks; posting can be granted without reading. What it may do is the intersection of the organization's approval, the conversation's and the resource's current policy. Conversations with guests are open to an app only where the approval says so.

**CHAT-081 P1 Who receives what**

| Event or action | Rule |
| --- | --- |
| An event from an outside service | Checked against the installation, the source, the event type and the destination conversation. An app may be allowed only to post notifications to named conversations |
| A message posted, edited or removed | Delivered to an app that holds both read access to the conversation and the subscription. The event carries its type, its version and authorized references; the app reads the text through the API within its grant |
| An app mentioned | Delivered only to the app mentioned, only in a conversation where it is enabled. A task starts only from a new message by a person that mentions the app by reference (CHAT-011) |
| A task's progress | Only the worker running a task updates it. The app shows the state in the thread it came from while it may post there; the task's details and results open under the reader's own access |
| Shared receipts (CHAT-174) | Available only to people who can currently read the message |
| Read positions and notification settings | Seen and changed only by the person themselves |

**CHAT-082 P1 Delivery**
Events go out through the platform's outbox and queues (EVT-01, EVT-02, EVT-05), each with a stable id, signed for outside receivers. Grants and access are checked when an event is queued and again before each attempt; a grant taken back stops what is pending under it. Receivers drop repeated ids. The chain of causes is kept, so that an app's reply or a task's update never starts the same automation again (EVT-06). The audit log records the app, the person who caused it, the destination, the task and the outcome.

**CHAT-083 P1 For developers**
The event types, their schemas and versions, the grants they need and the installation flow are published with the HTTP API and the MCP tools. An outside developer receives events by signed webhooks in the platform's event envelope (CloudEvents), acts through the HTTP API, and gives an agent the workspace's tools through MCP. The first integrations come with examples of installing, asking for grants and subscribing that others can copy.

**CHAT-084 P1 Encrypted conversations**
Apps get no message events and no mentions from an encrypted conversation.

### 3.9 GitHub notifications

**CHAT-090 P1 Connecting GitHub**
An administrator installs the GitHub App and maps repositories and event types to destination conversations. The first events are a pull request opened, a pull request merged and a check that failed.

**CHAT-091 P1 Receiving**
The receiver verifies GitHub's signature on the raw body, accepts a delivery once per installation and delivery id, stores it durably before answering, and posts asynchronously as the GitHub app. A deployment on a private network receives deliveries through an endpoint GitHub can reach or a configured relay.

**CHAT-092 P1 What is shown, and to whom**
A card with the summary the mapping allows and a link to GitHub. Details of a private repository are posted only to a conversation whose members and history visibility fit the audience the mapping approved; a conversation with guests fits only where the mapping says so. Where the audience cannot be held, nothing is posted.

### 3.10 A task from `@workspacebot`

**CHAT-100 P2 Starting**
A person mentions `@workspacebot` in a thread with a request and file references, such as "summarize this budget". A mention in the main timeline makes that message the thread's root. The system checks that this person may start that kind of task in that conversation; guests may not (CHAT-064).

**CHAT-101 P2 One task, as the person, narrowed**
One mention makes one durable task, whatever is replayed or retried. The agent works with a credential limited to that task. What it may do is the requester's current delegation narrowed to the files they chose, the tools the installation allows, and the organization's policy on data leaving it and on models (AG-02, AG-04). All of it is checked again when the task runs, retries, resumes and reads anything.

**CHAT-102 P2 Its state in the thread**
The app shows in the original thread, as itself: queued, running, waiting for input, completed, failed or cancelled, with a link to the task. The requester can cancel it there. The answer to "waiting for input" is given in the task's view.

**CHAT-103 P2 Its result**
A result made from material some members cannot read stays in the task's view, opened under each reader's access. Posting it into the thread is a separate step that checks the thread's audience.

**CHAT-104 P2 What the pilot may do**
The first pilot runs read-only tasks. Writing a file, changing code or opening a pull request needs a capability granted for it, permission on the target, and the approval the organization's policy asks for.

**CHAT-105 P2 What does not start a task**
An app's own message, an edit of an earlier message, a copied or forwarded mention, or text that only looks like one.

### 3.11 The provider

**CHAT-110 P0 Verified before it is built on**
Matrix is verified before product code: two people exchanging thread messages live; read positions of a thread kept apart from the main timeline and back after a reconnect on another device; a removed member losing access within CHAT-005's time; what was sent offline arriving once; events replayed after a restart handled once; history visibility for new members as CHAT-004 needs it; guests as ordinary accounts of the organization. A failed verification means a provider on the workspace database behind the same contract (COM-08), with these requirements unchanged.

**CHAT-111 P0 Chat stands alone**
Chat is an optional module (COM-01): the file suite works without it, and people writing to people needs no agent service, Copilot or AG-UI (SUP-01).

### 3.12 Message recall

**CHAT-112 P1 Organization policy for taking back messages**
An organization sets `chat.messageTakeBack` to choose how authors take back messages they sent: `"remove"` (the default, matching Google Chat: authors remove their own messages without a time limit, leaving "Message removed") or `"recall"` (matching WeChat, Feishu and DingTalk: authors recall their own messages within a configured time window, leaving a recall notice). Three companion organization settings govern recall mode: `chat.recallWindowMinutes` (default `1440` minutes / 24 hours from Feishu's published administrator default; range `2` to `10080` minutes, with the 2-minute minimum from WeChat and up to 7 days), `chat.recallReedit` (boolean, default `true`, whether authors may re-edit recalled text in their client), and `chat.recallReeditMinutes` (default `5` minutes from WeChat; range `1` to `60`). Changing the mode or window affects only later actions: every removed or recalled message persists its removal kind (`remove` or `recall`) and the policy mode in effect at the time so earlier notices never change retroactively.

**CHAT-113 P1 Author recall within window, agents and window-free moderation**
When `chat.messageTakeBack` is `"recall"`, recall replaces remove for a message's author across direct messages, group conversations, spaces, threads and the conversation with oneself, served through the single capability `chat.message.remove`. Within `chat.recallWindowMinutes` of the message's server timestamp, the author may recall it; once the window has passed, the server refuses with `recall_window_passed` and the reason naming the configured window, and the client shows the Recall action disabled with that reason rather than faking removal. Agents posting on a person's behalf, secretary posts and delegated undo (`identity.activity.undo`) are bound by the same author recall window and receive `recall_window_passed` after it elapses. Space managers and organization administrators retain window-free moderation: they can remove another member's message at any time regardless of `chat.messageTakeBack` or `chat.recallWindowMinutes`, recorded and attributed as moderation removal rather than an author recall; taking back their own messages follows the author policy.

**CHAT-114 P1 Recall notice, client-only re-edit and notification withdrawal**
Recalling a message replaces its body in the timeline with a recall notice ("You recalled a message" for the author; "<name> recalled a message" for other members) while keeping any thread under it readable (CHAT-012) and clearing translations and link previews. When `chat.recallReedit` is enabled and the recalled message had text, `chat.message.remove` returns `recalledText` (text, mentions and everyone flag) once to the recalling author alone; the server never stores or re-serves the recalled text for re-edit. The author's client holds `recalledText` in memory for `chat.recallReeditMinutes` and offers an inline **Re-edit** action beside the recall notice that restores the draft into the composer; the action disappears when the timer expires, when the page reloads, or once used. Recalling a message withdraws notifications caused by it in both Chat (`chat_notifications`) and the shared notifications module (`withdraw(..., "all")`) so unread and already-delivered inbox alerts disappear across devices.

**CHAT-115 P1 Bridged platforms recall and warnings (BR9)**
When a natively posted message synced to a bridged external platform ([requirements-chat-bridges.md](requirements-chat-bridges.md), BRG-052) is recalled, Chat propagates platform recall to Feishu/Lark, DingTalk and WeCom, and platform delete to Slack, Microsoft Teams, Google Chat and Discord. If a bridged platform refuses the recall (for example, Feishu's own 24-hour recall limit or missing permission), the local recall still stands and `chat.message.remove` returns structured `bridgeWarnings` identifying the platform and reason so the caller is informed without rolling back the local recall. When an external author recalls or deletes a bridged message on a paired platform while `chat.messageTakeBack` is `"recall"`, the native timeline displays `<name> (<platform>) recalled a message`, withdraws its notifications and removes its Knowledge passage.

**CHAT-116 P1 Retention, legal holds, Knowledge, decision evidence and content-free audit**
Recalled messages remain subject to the organization's retention rules and legal holds through `RETENTION_PORT` (CHAT-071): an active legal hold or keep rule prevents permanent purge of the underlying retention record while the recalled message stays hidden from timeline readers, search and Knowledge. Emitting `chat.message.removed` removes the message's passage from the Knowledge content index so search and space-agent answers no longer return it. Citations and decision-log evidence referencing a recalled message render as unavailable: `"the source location is unavailable: recalled by its author"`. Every recall and moderation removal writes an audit record naming the actor, role (`author`, `manager`, `administrator`, or agent), conversation, message id, mode, removal kind, outcome and any bridge warnings, never recording or logging the message's text (CHAT-127).

**CHAT-117 P1 Administration, localization and program parity**
Organization administrators configure the take-back mode, recall window (with unit selector), re-edit toggle and re-edit duration in Admin › Apps › Chat › **Taking back messages**, with an inline note explaining manager moderation, retention/legal holds and non-retroactivity. Every label, notice, refusal reason and help text is localized through message ids in English and Chinese (CHAT-125). Policy reads and updates (`chat.policy.get`, `chat.policy.update`), message removal and recall (`chat.message.remove`), and the `chat.message.removed` event (carrying `by` and `kind`) are available equivalently over HTTP, MCP, the command line and Flows ([requirements-agent-friendly.md](requirements-agent-friendly.md)).

### 3.13 Lifecycle, inline media, conversation controls and ephemeral conversations (CL0–CL5)

Decision stages served: `discuss` and `decide` ([decision 0084](decisions/0084-phase-1-boundary.md)).

**CHAT-150 P0 Unified message visibility and expiry decision**
Chat evaluates whether a reader may see a message and when a message is due for removal through one shared lifecycle decision reusing membership, history grants, personal clear positions, retention/legal holds, provider redaction and removal events. Schema migrations assign no new deletion deadlines to existing messages and keep existing direct room keys valid. Ordinary send and read paths incur no extra database round trip and schedule no per-message worker job for ephemeral support.

**CHAT-151 P0 Composer drag-and-drop multi-file uploads and paste**
The ordinary composer accepts file picking, desktop drag-and-drop of one or more files, and clipboard image paste through one shared Drive upload, quota, sharing and send path (CHAT-042). Uploaded items remain queued in the composer until Send; failed uploads show an error with Retry and Remove controls and never send partial or failed attachments. Image and video uploads generate bounded lazy thumbnails via `@open-workspace/client-core/thumbnails`. Opening a queued attachment previews it in Chat without sending or leaving the draft. Chat checks current Drive permissions on each open. Protected, watermarked or restricted files stay in Drive for viewing. Eligible images offer editing. Video, audio, text, PDF and supported Office files open for viewing only. Other files show their details and a link once available in Drive.

**CHAT-152 P0 In-chat image lightbox and inline bubble video playback**
For authorized readers, clicking an image attachment opens an in-chat lightbox supporting zoom, pan, reset, keyboard shortcuts and touch gestures without navigating away, preserving timeline scroll position and returning focus on close. Video attachments render a lazy thumbnail with zero original video bytes fetched before Play, play and seek inline inside the bubble via Drive's authorized HTTP byte-range content route (`206 Partial Content`, no full download before seeking), release active media resources on unmount/close, handle codec failures gracefully, and fall back cleanly when a source lacks byte-range support. Revoked or restricted cards reveal no preview or filename. Other attachment types retain their existing opening and return behavior (CHAT-043).

**CHAT-153 P1 Classified search and resumable backfill**
`chat.message.search` supports type filters (`text`, `image`, `video`, `link`, `file`) for type-only browsing and combined keyword, sender, conversation and date queries with cursor pagination. Each matching message appears at most once. Type-only queries read indexed structured metadata (`has_image`, `has_video`, `has_link`, `has_file`), links are classified using the canonical text parser (`hasLinks`), and per-reader file access is resolved before exposing attachment matches. Pre-existing message classifications backfill in bounded, resumable batches without blocking ordinary timeline paging.

**CHAT-154 P1 Personal conversation pinning and reused controls**
Each person may pin or unpin conversations independently of starring (`chat.preference.update` with `pinned`); pinned conversations stay at the top of their section (below `self` when non-empty) ordered by pin recency and sync across devices. Existing per-conversation mute, global notification pause, group leave and space-manager removal rights are reused and verified alongside pinning.

**CHAT-155 P1 Personal history clear**
A member may clear their own visible history in a conversation (`chat.conversation.clear`), recording a monotonic server-side position floor (`clearedBeforePosition`) on their membership row and emitting `chat.conversation.cleared` to their inbox. Clearing syncs across the caller's devices and hides messages at or before the floor across conversation list previews, direct message lookups, threads, quotes, file lists, unread badges/counts and search, while leaving other members' history untouched and displaying subsequent new messages normally.

**CHAT-156 P1 Independent admin edit and delete switches and age windows**
Organization administrators independently configure whether authors may edit their own ordinary messages (`chat.messageEditEnabled`, default `true`) and within what age window (`chat.messageEditWindowMinutes`, default `0` = unlimited, range `0..10080`), and whether authors may delete/remove their own ordinary messages (`chat.messageDeleteEnabled`, default `true`) and within what age window (`chat.messageDeleteWindowMinutes`, default `0` = unlimited, range `0..10080`). Space managers and organization administrators retain window-free moderation on other members' messages.

**CHAT-157 P1 Conversation history switch with send-based 24-hour expiry**
Admin policy (`chat.historyDefaultLocked` and `chat.historyToggleAllowedBy`: `participants` | `managers` | `admins`) controls who may toggle per-conversation history (`chat.conversation.history.set`). New ordinary messages accepted while `historyEnabled === false` receive a send-based expiry deadline (`sentAt + chat.historyOffExpiryHours * 3_600_000`, default `24` hours per [Google Chat history](https://support.google.com/chat/answer/7664687?hl=en)). Turning history on → off → on affects only messages accepted during each state; messages accepted before a toggle retain their prior policy and re-enabling history preserves already-assigned deadlines. Existing new-member history visibility (CHAT-004) and organization retention/holds (CHAT-071) continue to apply.

**CHAT-158 P1 Distinct one-to-one ephemeral text conversations**
Ephemeral messaging ships default-off (`chat.ephemeral.enabled = false`). When enabled by an administrator, the administrator also configures allowed read-timer bounds and default (`chat.ephemeral.{min,max,default}ReadSeconds`, defaults `5` / `604800` / `30`) and unread-lifetime bounds and default (`chat.ephemeral.{min,max,default}UnreadSeconds`, defaults `300` / `604800` / `86400`). A user explicitly starts a distinct 1:1 ephemeral text conversation (`chat.ephemeral.create`) alongside their ordinary DM with the same person without altering the ordinary DM's identity, messages or settings. The initiator chooses read and unread durations within admin limits at creation and may update them for future sends (`chat.ephemeral.timer.set`). Both participants see the active timers, who may end the session, and the honest limits of disappearing messages (screenshots, backups, already-copied text) before writing.

**CHAT-159 P0 Ephemeral read-triggered countdown and multi-device semantics**
At server acceptance, every ephemeral message receives `unreadExpiresAt = sentAt + unreadSeconds * 1000` and initial `expiresAt = unreadExpiresAt`. On the recipient's first confirmed display (`chat.ephemeral.display` sent in a batch by a focused, visible timeline for specific displayed message IDs), the server atomically sets `readTriggeredAt = now` and `expiresAt = min(unreadExpiresAt, now + readSeconds * 1000)` ([Telegram Secret Chats reference](https://telegram.org/faq#q-how-do-self-destructing-messages-work)). Prefetching, notifications, the sender opening the room, advancing the ordinary read cursor, edits and repeated reads on additional recipient devices must never start or extend the countdown.

**CHAT-160 P1 Ephemeral manual removal, end-for-both and admin disable**
The sender may remove their own ephemeral message early (`chat.message.remove`). Either participant may explicitly end the entire ephemeral conversation for both after confirmation (`chat.ephemeral.end`), preventing further sends and expiring/redacting session content. When an administrator turns `chat.ephemeral.enabled` off, creating new ephemeral conversations and sending new ephemeral messages are refused, while existing accepted deadlines and either participant's ability to end an existing session remain honored.

**CHAT-161 P0 Ephemeral plain-text-only boundary and zero leakage**
Ephemeral v1 permits only plain text between the two participants and enforces this at the service boundary for both UI and programmatic callers (refusing attachments, Drive cards, embeds, voice messages, apps/connectors, threads, quotes, polls, surveys, meetings and forwarding). Ephemeral message bodies are excluded from notifications, device-persistent drafts/outbox, search indexes, Knowledge/AI/summaries/copilot context, translation, forwarding, flows, routine exports and logs. Capability declarations document excluded channels (e.g., flows). Audit and deduplication records remain strictly content-free.

**CHAT-162 P0 Server-enforced expiry without worker, batched cleanup and legal-hold precedence**
The server enforces message expiry on every read, list, locate, quote and thread path using the current clock even when the cleanup worker is paused or down — expired message bodies are never returned. Open clients remove expired messages at their next-deadline timer and on reconnect. A batched worker sweep queries due messages via a due-time index and idempotently redacts original and edit events so replay or retried sends can never resurrect a removed body. Before any destructive redaction or deletion, the server checks `RETENTION_PORT` for active legal holds or keep rules: when a mandatory preservation conflict exists, creating/sending ephemeral messages is refused or, for a newly imposed hold on existing messages, the underlying retention record is preserved for authorized legal-hold export while participant access still expires on schedule.

## 4. Non-functional requirements

Measured on the light tier, one machine, unless stated. The owner confirmed these figures. Those that are limits, such as members in a space, messages a second from one person, the size of an upload and the history N, are settings the organization's administrators set within what the deployment allows.

| Id | Requirement |
| --- | --- |
| CHAT-120 | A message reaches the open pages of the conversation's members within 1 second at the 95th percentile; a notification within 5 seconds |
| CHAT-121 | Read positions reach the person's other devices within 2 seconds (CHAT-030); a removed member is cut off within 5 seconds (CHAT-005) |
| CHAT-122 | The first release is measured at an organization of 1,000 people, spaces of 500 members, 100 messages a second across the organization, and a conversation of 100,000 messages that pages smoothly |
| CHAT-123 | Chat's client and the provider's SDK load only when Chat is opened; the first script keeps its budget |
| CHAT-124 | The list, timeline, thread and composer are usable from the keyboard; new messages are announced politely to screen readers; the default client's accessibility target holds |
| CHAT-125 | Texts are messages in every interface language; times follow G7 |
| CHAT-126 | The provider's data is backed up and restored together with the workspace's |
| CHAT-127 | The audit log records membership and role changes, settings, guests added and removed, apps installed and enabled, deliveries and tasks, never message text unless retention or discovery requires it (CHAT-071) |
| CHAT-128 | The figures of this section are proven by load tests kept in the repository (`tests/perf`), which simulate the organization's people sending, reading and being notified, and run before each release and on demand; a release that misses one says so |

### 4.1 Workspace link cards, outside link previews, and the message toolbar (LK0–LK5)

| Id | Priority | Requirement |
| --- | --- | --- |
| CHAT-129 | P0 | Modules declare their resource link patterns and per-reader card resolvers in their manifests (`RESOURCE_LINKS`, `registerResourceLinks`); a reader without access learns nothing (`state: "restricted"`), and links of another deployment or organization stay plain links |
| CHAT-130 | P0 | Pasted, typed, or linked workspace URLs are recognized in the composer (removable before sending), stay in the message bubble as text with up to 5 cards hanging underneath, apply CHAT-041 sharing checks, and never send resolved titles to bridged platforms or search |
| CHAT-131 | P1 | Outside `https` links get a preview card fetched once by the server for the sender through the guarded public HTTPS client (SSRF-safe, max 3 redirects, 5s timeout, 512 KB, worker HTML head parser, re-encoded image stored in `chat-link-previews`, readers never contact the outside site) |
| CHAT-132 | P1 | Outside previews and workspace link cards are governed by organization and personal settings (`chat.linkCards.workspace`, `chat.linkPreviews.{outside,withGuests,blockedDomains,allowedDomains,cacheMinutes}`), audited via `chat.policy.changed`, with `chat.link.preview` served over HTTP, MCP, CLI, and Flows |
| CHAT-133 | P1 | Recall, deletion, and retention remove stored outside previews and images; search indexes outside preview titles |
| CHAT-134 | P0 | File cards follow Google Chat (header with icon, title and Copy link; reading-scale cover well; owner row with role and optional manager access chip; activity row; conditional "Summarize this file" Copilot trigger; restricted/trashed/deleted/loading/error states) |
| CHAT-135 | P0 | Card covers come from Drive's cover service cached by `savedAt` (never by sending file content through the browser), falling back to `Miniature` without `WORKSPACE_COVERS_URL`, and withheld for unauthorized, protected, or preview-forbidden files |
| CHAT-136 | P0 | Access management on cards (extension): senders with share rights can grant conversation/member access on send; owners/managers see an inline access chip to change or remove conversation access; every grant is an audited Drive grant |
| CHAT-137 | P0 | Card "Copy link" copies the file link (with range/slide) with "Link copied"; More's "Copy message link" copies the message link; "Forward message" checks access per recipient conversation and offers granting access |
| CHAT-138 | P1 | Conversation list and notifications show `"[Docs] <title>"` (localized app kind label) to authorized readers and `"shared a file"` to others |
| CHAT-139 | P0 | Every message (plain or with a card) displays Google Chat's hover/focus toolbar: 3 per-person recent quick reactions (synced via settings, measured defaults until used), plus add reaction, edit (own) / reply (other), thread-reply shortcut, and More |
| CHAT-140 | P0 | More menu follows Google Chat's three-group order (Quote in reply, Forward message; Mark as unread, Star, Pin to board, Forward to inbox, Add to Tasks, Copy message link, plus extensions Translate and Mark as a decision; Delete or Recall) |
| CHAT-141 | P0 | Mark as unread from a message (`chat.unread.mark`) moves the caller's read position just before that message across devices |
| CHAT-142 | P1 | Private message starring (`chat.message.star`, `chat.message.unstar`, `chat.starred.list`), visible only to the caller in Starred and disappearing if access is lost |
| CHAT-143 | P1 | Existing message pin is labelled "Pin to board" |
| CHAT-144 | P1 | Forward to inbox (`chat.message.toInbox`) delivers the message with cards as links and a link back into the caller's own workspace mailbox via `INBOX_FORWARD` (hidden without Mail or a mailbox; never targets another recipient) |
| CHAT-145 | P1 | Add to Tasks (`chat.message.toTask`) creates a task in the caller's default Tasks list via `SPACE_TODOS.createFromSource` with up to 120-char title, full text + link back in notes, and the message as source |
| CHAT-146 | P0 | On phones, long-pressing a message opens a sheet with the quick reactions on top followed by all actions and More items in the same order |

### 4.2 Captures from the composer: screenshots, screen recordings and video messages (CP1, VM1)

One capture source serves Meet's screen sharing and Chat's captures, so that a desktop shell later replaces one folder ([decision 0096](decisions/0096-chat-captures-beyond-google-chat.md)). Google Chat has video messages and neither a screenshot tool nor a screen recorder; those two are extensions, marked so in [ui/chat.md](ui/chat.md#capture-screenshots-and-screen-recordings-cp1), and are drawn from Material Design 3's components with Material Symbols. The stage of a decision they serve is `discuss`: what is on a screen is shown to the people deciding, where they are talking.

| Id | Priority | Requirement |
| --- | --- | --- |
| CAP-001 | P0 | One capture source in `platform/client-core` (`capture`) is the only way a module gets a picture of the screen: `capabilities()` says what can be picked (tab, window, screen), whether a region can be drawn, a global shortcut works, the source has its own picker, and which sound comes with the picture; `pick({ purpose: share, still or record })` answers a stream, or why there is none. The browser's implementation wraps `getDisplayMedia`; Meet's screen sharing goes through it unchanged; a shell installs its own with `installCaptureSource` |
| CAP-004 | P0 | What a capture makes is uploaded and sent through the capabilities every file uses (Drive's upload, `chat.message.send`); the server gains nothing only one kind of client can use. `pnpm check` (`scripts/capture.mjs`) refuses `getDisplayMedia`, `MediaRecorder` and picture-in-picture calls outside client-core's `capture`, `recorder` and `floating` folders |
| CHAT-163 | P1 | Screenshot from the composer: the person picks a tab, a window or a screen in the capture source's picker, one frame is taken and the stream is stopped at once, the annotator opens with it, and confirming adds a PNG named "Screenshot <date time>.png" to the composer's queue through the upload path of CHAT-151. Dismissing the picker does nothing; cancelling the annotator leaves no file |
| CHAT-164 | P1 | The annotator (`platform/client-core/annotator`), canvas only: crop, rectangle, arrow, pen, text and mosaic, five colours, two widths, undo and redo, in the picture's own pixels. A mosaic replaces the pixels in the exported file, so nothing under it can be recovered. Escape cancels, Enter confirms, Ctrl+Z and Ctrl+Shift+Z step, every tool is reachable by keyboard. "Edit" in a queued picture’s preview opens the same annotator. Confirming replaces only that attachment in place and leaves the original Drive file untouched |
| CHAT-165 | P1 | Honest limits of a browser: the browser's picker decides what can be picked, there is no shortcut outside the tab and no selection drawn over the desktop; the capabilities say so and the button's tooltip says "pick a window or screen, then crop". The workspace cannot stop the operating system's own screenshots |
| CHAT-166 | P1 | Video messages, following Google Chat: a button beside the composer's microphone records a video message (the microphone's own menu chooses between dictation and a voice message); a camera is recorded with a countdown, a timer, Pause and Stop, then played back with Re-record and Send, up to `chat.videoMessage.maxSeconds` (default 180, Google Chat's three minutes). The message carries `clip: { kind, seconds, width, height }` and its one file, an uploaded video (the server refuses a clip on any other file), plays inline (CHAT-152), and is quoted, reacted to, forwarded and recalled as any message |
| CHAT-167 | P1 | The recorder (`platform/client-core/recorder`): any picture with every sound mixed into one track, by the browser's own `MediaRecorder`, with no conversion on a server (decision 0016). It records MP4 with H.264 and AAC where the browser can, any MP4 next, WebM last; a WebM gets its length written into its header in the client, since a browser leaves it out and a player then shows no length and cannot seek. It stops at its limit, when what is captured ends, and always stops every stream it was given |
| CHAT-168 | P1 | Screen recording from the composer: options first (narrate with the microphone, include the sound of what is shared), then the picker, a 3-second countdown, and a bar with the time, Pause, Stop and Discard; the capture button shows the time and stops it. The browser's own "Stop sharing" stops it too. It ends in a review with Add to message, Re-record and Discard, up to `chat.screenRecording.maxSeconds`. One recording runs at a time and is found again in the conversation it was started in after the person went elsewhere in the workspace. It is not offered while the person is in a call in any tab of this browser: recording a meeting is the meeting's recording, which tells everyone (R5) |
| CHAT-169 | P1 | Organization, department and group settings: `chat.screenshots.enabled` (default on), `chat.screenRecording.enabled` (default on), `chat.screenRecording.maxSeconds` (default 180 as Google Chat's recorded messages; 10 to 1800, the 30 minutes of Google Vids' recorder). A conversation says what its composer may capture in `capture: { screenshots, screenRecording, screenRecordingSeconds }`; an offer turned off is absent from the composer |
| CHAT-170 | P1 | Ephemeral conversations take no capture (CHAT-161). A capture is a file in the sender's Drive in the conversation's folder: sharing checks (CHAT-041), the file-sharing policy, guests' limits, retention, legal holds, labels and the audit of uploads and messages apply as to any upload. Recall or deletion removes the card and leaves the file (CHAT-040) |
| CHAT-171 | P0 | Capturing a screen or a camera is the client's own act and no capability. Everything after it is one: a program uploads a picture or a video and sends it with `chat.message.send`, and reads what a composer may capture from `chat.conversation.get` |
| CHAT-172 | P1 | The Add menu holds Upload from device and Add from Drive. One split capture button follows Emoji and precedes the recording controls. Its main part (scissors) takes a screenshot at once, its arrow opens Screenshot and Screen recording. While a recording runs it shows a red dot and the time and stops the recording. With one of the two turned off the button is the other and has no arrow; with both off, on a phone, where the capture source cannot pick, while editing and in ephemeral conversations it is absent. A composer narrower than 420px keeps both entries in the "+" menu. No keyboard shortcut in a browser |
| CHAT-173 | P1 | Every capture ends in the composer, never sent by itself, and on the clipboard inside the click that confirms: a screenshot as a PNG picture ("Added to your message and copied"), a screen recording as its file's workspace link once the upload has made it ("Added to your message. Link copied"), since a browser's clipboard takes text, HTML and PNG and no video; a shell whose clipboard takes files copies the file (`platform/client-core/clipboard`). When the clipboard refuses, the capture still joins the composer and the queued recording keeps a "Copy link" button |

## 5. Order of delivery and acceptance

| Stage | Done when |
| --- | --- |
| Verification of the provider | CAT-01 to CAT-06 |
| First release | CAT-10 to CAT-33 |
| After the first release | CAT-40 to CAT-46 |
| GitHub and app events | CAT-50 to CAT-56 |
| Agent tasks | CAT-60 to CAT-66 |
| Message recall | CHAT-AT-112 to CHAT-AT-117 |
| Lifecycle, media, controls & ephemeral (CL0–CL5) | CHAT-AT-150 to CHAT-AT-162 |

GitHub and agent tasks need apps' identities and installation grants; agent tasks also need people's delegation (K1, W9) and one configured agent adapter. They are verified one by one after the first release.

| Id | Scenario | What must be observed |
| --- | --- | --- |
| CAT-01 | Two members exchange messages in a thread | Each sees the other's messages live, in order |
| CAT-02 | A member reads the main timeline, reconnects on a second device | The main timeline is read on both; the thread's unread replies are still unread |
| CAT-03 | A member is removed from a room | Within 5 seconds no new message reaches them; their client cannot read further |
| CAT-04 | A client sends while offline, then reconnects | The message arrives once |
| CAT-05 | The provider restarts while events are being read | Each event is handled once: one audit record, one notification |
| CAT-06 | Members are added to a space with no history, with the last 20 messages, and with all of it | Each reads exactly what they were given, and nothing from before it, after a reconnect too |
| CAT-10 | A teammate mentions a reader on a reply with a workbook card | The notification opens the conversation, the thread and that reply |
| CAT-11 | The reader opens the card, reloads the editor, clicks Back to thread and replies | The workbook is the original; Back to thread finds the reply after the reload; the reply is posted in the same thread |
| CAT-12 | The reader opens the card and uses the browser's Back | The thread is shown at the reply, with an unsent reply restored on this device |
| CAT-13 | Two threads in a space have unread replies; the reader opens one | The other stays unread; the conversation's thread badge stays |
| CAT-14 | The reader reads the main timeline | Thread replies stay unread; the launcher counts the conversation once |
| CAT-15 | A member without access to a file opens its card | A restricted card, nothing of the file's title |
| CAT-16 | The sender sends a card to a space where two members cannot open it, granting the conversation as viewers | Both can open it; a member who then leaves the space cannot |
| CAT-17 | A file is uploaded from the computer and a screenshot pasted | Both are in the sender's Drive in the conversation's folder, sent as cards with previews for those with access |
| CAT-18 | Access to the file is taken away | The card turns restricted; the editor refuses with the file's restricted state |
| CAT-19 | The conversation's access is taken away from someone who has the editor open | Back to thread shows the conversation's restricted state |
| CAT-20 | The message with the card is removed, then the thread's root | Back to thread opens the surviving thread, then the conversation with the reason |
| CAT-21 | On a phone's width: open a thread, go back | The main timeline is at the same place |
| CAT-22 | A direct message, a mention and a followed reply arrive; a plain space message arrives | The first three notify by the person's settings; the fourth only marks unread |
| CAT-23 | A notification is opened after the person lost access | It says it cannot be opened, and shows nothing |
| CAT-24 | Notifications set to None, then a mention | No notification; the mention badge shows |
| CAT-25 | An edited and a removed message, and paging back through 1,000 messages | "Edited" and "message removed" are shown; the thread under the removed root stays readable; paging is smooth |
| CAT-26 | An administrator sets the largest history to 50 and locks the default for guests to none | Adding a member offers at most 50; adding a guest offers none |
| CAT-27 | The load test at the figures of section 4 | Delivery, read positions and notifications stay within CHAT-120 and CHAT-121; the report is kept with the release |
| CAT-30 | A manager makes a space that allows guests and adds a guest | The guest signs in, sees the space marked External, posts and replies |
| CAT-31 | The guest tries to add a member, rename the space, enable an app, mention everyone, start a task | Each is refused with the reason |
| CAT-32 | A member sends a file to that space | The External warning shows before the grant; the guest's access stays within the guest policy |
| CAT-33 | Guests are turned off for the organization | The guest loses access at once; the members keep the conversation |
| CAT-40 | Search by text, sender and date | Only readable conversations; a result opens the message in its thread |
| CAT-41 | A retention period passes | Messages older than it are gone for everyone, as the policy says |
| CAT-42 | An administrator opens the Admin page | Conversations and members, no message text; the provider's state; settings with their sources |
| CAT-43 | A meeting card is sent | It starts or joins the meeting where Meet provides it |
| CAT-44 | A person turns automatic translation on, and a colleague writes in another language | The message shows in the reader's language with a control naming the original's language, which shows the original and the translation again; a reader who left it off sees the message as written; the preview in the list and the notification are as written; an edit replaces the translation. With it off, the message's actions offer "Translate message", and the result shows under the message for that reader only |
| CAT-45 | Automatic translation at its three levels | Off for everyone until someone turns it on; an organization turns it on as its members' default, and a member turns it off for themselves; the organization locks it off, and a member's switch is disabled with the reason; the deployment locks it off, and the organization's setting is refused with the reason |
| CAT-46 | No translation service is configured and no model serves the use, or the use is turned off | No message shows a translate action and Chat's settings show no automatic translation; the capability answers that translation is not configured; once an administrator configures a translator, both appear |
| CAT-50 | GitHub delivers the same pull request event twice | One message |
| CAT-51 | A delivery with a bad signature, from an unapproved repository, or for an unapproved conversation | Nothing is posted |
| CAT-52 | The grant is taken back before a retry | The retry posts nothing |
| CAT-53 | A member joins a conversation mapped to a private repository whose audience they are outside | No private details reach them; the mapping's notifications stop where the audience no longer fits |
| CAT-54 | An app with only the posting grant tries to read the conversation | Refused |
| CAT-55 | A subscribed app receives a message event | It carries type, version and references, not the text; the app reads the text through the API within its grant |
| CAT-56 | Another organization | Receives nothing from this installation |
| CAT-60 | A permitted member mentions `@workspacebot` about a workbook | One task; its state returns to the thread; the requester cancels it there |
| CAT-61 | The event is replayed; the bot's reply and a copied mention are posted; the message is edited | No further tasks |
| CAT-62 | A requester without access to a file names it | The agent receives nothing of it; the task says why |
| CAT-63 | Access to the file is taken away before a retry | The retry cannot read the file |
| CAT-64 | The result comes from a file that some members of the thread cannot read | It stays in the task's view; posting it to the thread checks the audience |
| CAT-65 | A guest mentions `@workspacebot` | No task; the reason is shown |
| CAT-66 | The organization's policy keeps the file inside the company and the agent is outside | The task does not send it, and says why |
| CHAT-AT-112 | An administrator switches `chat.messageTakeBack` from `"remove"` (default) to `"recall"` with a configured window and re-edit settings, then switches back | New organizations default to `"remove"`; earlier removed or recalled messages keep their recorded notice and mode; changing the policy applies only to later actions |
| CHAT-AT-113a | In recall mode, an author recalls a message within `chat.recallWindowMinutes`, then attempts to recall an older message (directly, via an agent posting on their behalf, or via `identity.activity.undo`) | The in-window message is recalled; after the window elapses, the server refuses with `recall_window_passed` and the client shows Recall disabled with the reason naming the window |
| CHAT-AT-113b | In recall mode, a space manager or organization administrator removes another member's message after `chat.recallWindowMinutes` has elapsed | The removal succeeds without a window check and is attributed as moderation removal (distinct from author recall) in the timeline and audit record |
| CHAT-AT-114 | An author recalls a text message with `chat.recallReedit` enabled while another member has an unread notification for it | The author sees "You recalled a message" with an inline **Re-edit** button, other members see "<name> recalled a message", any thread under it stays readable, `recalledText` is returned once to the author only and never stored on the server, **Re-edit** restores the draft into the composer and vanishes after `chat.recallReeditMinutes` or reload, and Chat plus shared notifications are withdrawn (`withdraw(..., "all")`) |
| CHAT-AT-115a | A natively posted message bridged to external platforms (BR9) is recalled, including one where Feishu refuses past its 24-hour ceiling | Recall propagates to Feishu/Lark/DingTalk/WeCom and delete propagates to Slack/Teams/Google Chat/Discord; when a platform refuses, the local recall stands and `bridgeWarnings` reports the platform and reason |
| CHAT-AT-115b | An external author recalls a bridged message on a paired platform while `chat.messageTakeBack` is `"recall"` | The native timeline renders `<name> (<platform>) recalled a message`, withdraws notifications for it and removes its passage from Knowledge |
| CHAT-AT-116 | A message under an active legal hold (or cited as decision evidence) is recalled | `RETENTION_PORT` preserves the underlying retention record while the message stays hidden from normal readers, search and Knowledge; decision evidence renders `"the source location is unavailable: recalled by its author"`; the audit log records actor, role, mode, kind, outcome and warnings with no message text |
| CHAT-AT-117 | An administrator configures **Taking back messages** in Admin › Apps › Chat and a program reads/updates policy and recalls a message | Admin UI saves mode, window with unit selector, re-edit toggle and minutes in English and Chinese; HTTP, MCP, CLI and Flows expose `chat.policy.get`, `chat.policy.update`, `chat.message.remove` and `chat.message.removed` identically under the same authorization rules |
| CHAT-AT-150 | Upgrade an existing SQLite and PostgreSQL workspace with ordinary DMs, groups and threads across migration 800 | Existing direct room keys and messages stay intact with no deletion deadlines assigned; send/read/edit/delete/search/paginate/reconnect work with zero extra DB round trips or per-message jobs |
| CHAT-AT-151 | Drop multiple files onto the ordinary composer, simulate one upload failure, retry or remove it, paste an image and preview queued files | Closing the preview retains the draft and file order. Uploads remain queued until Send, failed uploads do not send, retry/remove work cleanly, and sent items use the normal Drive upload, quota and sharing path |
| CHAT-AT-152 | An authorized reader opens an uploaded image and plays/seeks an uploaded video in Chat; a revoked reader views the same cards | Image opens in-chat with zoom, pan, reset, keyboard/touch close retaining scroll/focus; video fetches zero bytes before Play and seeks via `206 Partial Content` inline in the bubble; non-range/codec failures degrade cleanly; revoked reader sees no preview or filename |
| CHAT-AT-153 | Run type-only (`image`, `video`, `link`, `file`, `text`) and combined keyword + type + sender/conversation/date searches with pagination | Each matching message appears once; links match the text parser; per-reader file access filters attachment matches; bounded resumable backfill classifies older rows without blocking paging |
| CHAT-AT-154 | Pin and unpin conversations independently of starring; exercise mute, global notification pause, group leave and manager removal | Pinned conversations sort above unpinned ones independently of star state and sync across devices; mute, pause, leave and manager removal continue passing |
| CHAT-AT-155 | Member A clears their own history in a DM/space; check Member A's second device and Member B's session; send a new message | Member A's devices hide earlier messages in previews, direct lookups, threads, quotes, files, unread badges and search; Member B retains all history; new messages appear normally for both |
| CHAT-AT-156 | Admin configures edit/delete enabled switches and minute windows, testing boundary timestamps with an injected clock | Defaults remain enabled and unlimited; disabled actions or expired windows are refused for authors; space managers and admins retain window-free moderation |
| CHAT-AT-157 | Toggle ordinary conversation history on → off → on under admin toggle policy and advance the injected clock across 24 hours | Messages sent with history on retain their policy; messages sent while off expire at `sentAt + 24h` even after history is turned back on; unauthorized toggles are refused |
| CHAT-AT-158 | Admin enables ephemeral chat with min/max/default timers; User A starts an ephemeral 1:1 session with User B while both already share an ordinary DM | Both see timers, end-rights and limits banner before writing; initiator timer changes apply to future sends only; ordinary DM keeps its id, messages and settings unchanged |
| CHAT-AT-159 | User A sends ephemeral messages; User B prefetches/gets notifications (no trigger), then opens on Device 1 (triggers), then opens on Device 2 | Unread deadline is set at send; only first confirmed visible display by recipient sets `min(unreadDeadline, now + readSeconds)`; repeat device reads, sender views and ordinary read cursor never start or extend the timer |
| CHAT-AT-160 | Sender removes an ephemeral message early; either participant ends the session for both after confirmation; admin turns ephemeral off | Early removal hides body immediately; ending locks session and expires content for both; admin off blocks create/send while honoring accepted deadlines and end-for-both |
| CHAT-AT-161 | Attempt attachments, threads, forwarding, search, Knowledge indexing, translation, notifications body and flows on an ephemeral conversation | Service boundary refuses non-plain-text payloads; ephemeral bodies never appear in notifications, persistent drafts/outbox, search, Knowledge, AI summaries, translation, forwarding, flows or logs |
| CHAT-AT-162 | Pause the cleanup worker, advance clock past expiry, read via API/MCP/UI; then run worker cleanup and repeat under an active `RETENTION_PORT` legal hold | Even with the worker paused, expired bodies are unreadable on server and removed on open client; replay/retry never resurrects bodies; active legal holds preserve retention records for authorized discovery export while participant access expires; ordinary DM remains normal |
| CHAT-AT-163 | Take a screenshot from the composer's capture button; crop it, cover a line with a mosaic, draw an arrow, undo and redo, add text; confirm; cancel another | The stream ends once one frame is taken; the cropped PNG joins the queue as "Screenshot <date time>.png" and the clipboard holds the same picture; no pixel of the covered line is in the file; "Edit" in the queued picture’s preview reopens the annotator and replaces the file; a cancelled screenshot uploads nothing |
| CHAT-AT-166 | Record a video message with the camera, stop it early and record it again for 20 seconds, send it and answer the question about who may open it; another member plays it; an administrator sets the limit to 10 seconds, then turns video messages off; read and send over HTTP and MCP on SQLite and PostgreSQL | A countdown, the time against the limit, Pause and Stop; the review plays the take with its length; nothing is sent before Send; the message says "Video message · 0:20", carries `clip`, and plays for the reader; the limit stops a recording by itself and says so; off, the button is gone and the server refuses a clip; a clip longer than the limit, without its one file or with two is refused ([`chat-video-message.spec.ts`](../tests/chat-video-message.spec.ts), [`chat-video-message.test.ts`](../apps/api/src/chat-video-message.test.ts)) |
| CHAT-AT-168 | Record a screen from the capture button's menu without narration; pause, resume, stop from the button; review; add to the message; send; another member plays it | Countdown, then the bar and the button show the time; the review's video says its length; the queue holds "Screen recording <date time>.mp4 or .webm" and the clipboard its file's link, which the queued item copies again; the reader's inline player shows the same length and seeks; Discard keeps nothing and ends the capture |
| CHAT-AT-169 | An administrator sets the longest recording to 10 seconds, then turns each offer off in turn; read the conversation over HTTP and MCP on SQLite and PostgreSQL; narrow the composer; use a phone | The recording stops at 0:10 and says so; with recording off the arrow is absent, with screenshots off the main part records, with both off there is no button; `capture` in the conversation says each; 9 and 1801 seconds are refused; under 420px both entries are in "+"; a phone has no button |

## 6. Relation to the main requirements

| This supplement | Main requirements and others |
| --- | --- |
| CHAT-002, CHAT-005, CHAT-040 to CHAT-044 | AUTH-13, MOD-05, COM-03; [design/permissions.md](design/permissions.md) |
| CHAT-016 | CFG-04, GLB-006, AG-05; the translation module and its translator ([design/models.md](design/models.md#8-translation), [decision 0053](decisions/0053-automatic-translation-and-dedicated-services.md)) |
| CHAT-060 to CHAT-066 | The organization's guests (W4), sharing outside and guest policy (AUTH, design/permissions.md) |
| CHAT-033, CHAT-034 | The live channel (K2), notifications and push (K3), G7 |
| CHAT-070 | AUTH-09, COM-08 |
| CHAT-080 to CHAT-084 | AG-02, AG-03, AG-08, EVT-01, EVT-02, EVT-05, EVT-06; app sign-in ([decision 0023](decisions/0023-apps-sign-in-with-oauth.md)) |
| CHAT-100 to CHAT-105 | AG-02, AG-04; tasks ([decision 0021](decisions/0021-tasks-events-and-audit.md)); models' policies ([design/models.md](design/models.md)) |
| CHAT-110, CHAT-111 | COM-01, COM-08, SUP-01; [decision 0006](decisions/0006-chat-and-meet-built-here.md) |
| CHAT-112 to CHAT-117 | CHAT-012, CHAT-071, CHAT-125, CHAT-127; bridged platforms ([requirements-chat-bridges.md](requirements-chat-bridges.md), BRG-052); program channels ([requirements-agent-friendly.md](requirements-agent-friendly.md)); retention holds (`RETENTION_PORT`), shared notifications (`modules/notifications`), Knowledge index and `identity.activity.undo` |
| CHAT-150 to CHAT-162 | CHAT-012, CHAT-040 to CHAT-045, CHAT-070, CHAT-071, CHAT-120 to CHAT-128; Drive byte-range content route (`modules/drive`); retention holds (`RETENTION_PORT`); program channels ([requirements-agent-friendly.md](requirements-agent-friendly.md)); decision stages `discuss` and `decide` ([decision 0084](decisions/0084-phase-1-boundary.md)) |

## 7. Settled and open

Settled by the owner on 2026-11-21: a file can be granted to a conversation from the first release, so that access follows its membership (CHAT-041, [decision 0026](decisions/0026-chat-files-and-guests.md)); history for new members as CHAT-004 says; the figures of section 4, with load tests and limits administrators set; a voice message's recording kept in the provider's media store, its transcript being what search and agents read (CHAT-074).

Open, each with the proposal the documents follow until answered:

- **Guests signing in.** A guest needs an account the deployment admits. Proposed: the identity module's invitations, with a sign-in provider that admits outside addresses; checked with W4 before the first release.
