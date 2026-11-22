# Chat: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

The first release is M1.2 and M1.3 after the provider is ready. Its acceptance path is a mention or unread reply, the original thread, the Drive workbook, and a return to the same thread. Search, meeting cards and optional integrations follow.

## M1.0: Verification

Before any product code. The combination is tried in a throwaway setup and judged against these points. The result is written into [decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md) as a yes or a no with the evidence.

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

If it is a no, the provider is written on the workspace database behind the same contract, and steps M1.1 to M1.4 stay as they are.

The [M1.0 verification](VERIFICATION.md) recommends the workspace-database provider and awaits the owner's decision. The M1.1 contract review settles which provider-specific steps below apply to that design.

Can run beside: anything. It needs nothing of the platform.

## M1.1: The provider

Needs: W4, W5, W7.

1. The contracts package: the model, `ChatProvider`, the capability and event definitions
2. Users and sessions on the homeserver for members; ending them when a member is suspended or removed
3. Conversations and their members carried over as rooms, membership and power levels
4. The event stream into audit, flows and notifications. Checkpoint confirmed provider events and deduplicate their publication when replaying after a restart (EVT-01, EVT-02)
5. Starting and supervising the homeserver; or using one whose address is given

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

1. Search authorized conversations by text, conversation, sender and date, with results linked to the message and thread
2. Retention by the organization's policy
3. The Admin page: whether the homeserver runs, its version and how much it stores; conversations and their members without their messages; the policy for encryption, federation and retention; when the last backup was made
4. The meeting card, which starts or joins a meeting when `modules/meet` provides that ability

## Optional integration pilots after the first release

### GitHub notifications and app events

Needs: W6 for settings, W7 and W14 for delivery, app identity and grants through K1 and W9.

1. Register apps and authorize their actions, event types and conversations as in [the design](DESIGN.md#installing-an-app-and-granting-access). Use the event registry and the existing task queue
2. Connect a GitHub App to selected repositories and a destination conversation. Verify incoming deliveries and post an approved pull request or check notification under the app identity
3. Verify the reusable subscription contract with one scoped subscriber. Deliver signed events with authorized references and stable IDs. Publish the event schemas, grants and setup instructions for another app using the same contract

Proves: CAT-50 to CAT-56. The same GitHub delivery posts once. An invalid signature, unapproved repository, unapproved destination audience or revoked grant produces no unauthorized post. Joining a conversation cannot expose private repository history to an unapproved member. A posting-only app cannot read the conversation. An authorized subscriber receives the selected event in its assigned conversation. Revoking access before a retry stops delivery, and a different organization receives nothing from that installation.

### Agent tasks in a thread

Needs: App grants, W9 for user delegation and task identity, W14 for tasks, and one configured agent adapter. The pilot can use an approved existing agent runtime through that adapter.

1. Accept a structured `@workspacebot` mention from an authorized person. Start a read-only task with the selected references and a scoped credential. Use the same task contract for other adapters
2. Show progress and a task link in the originating thread. Support cancellation and private results in the task view

Proves: CAT-60 to CAT-66. A permitted mention about a workbook starts one run and returns its status to the original thread. Replay, bot output and copied mention text create no additional tasks. A requester without file access cannot send its contents to the agent. Revocation before a retry prevents the agent from reading the file again. A result that the thread's audience cannot read stays in the authorized task view.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
