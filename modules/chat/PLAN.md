# Chat: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## M1.0: Verification

Before any product code. The combination is tried in a throwaway setup and judged against these points. The result is written into [decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md) as a yes or a no with the evidence.

1. **Install.** Tuwunel runs as an optional service of its own ([decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)): a container image, or its released binary, started with the workspace by one command (a compose profile) on every platform the product supports, and reached by URL; a homeserver the company already runs can take its place. Where there is no released binary, build it from the released source
2. **Signing in.** A person signed in to the workspace has a chat session without signing in again. Choose the mechanism
3. **Leaving.** Suspending a member ends every chat session of theirs and their access to rooms. Measure how long it takes
4. **The features.** Threads, mentions, reactions, read receipts, editing and removing a message work through `matrix-js-sdk` against Tuwunel
5. **Losing the connection.** A client that was offline catches up, and what it sent while offline arrives once
6. **The event stream.** The provider learns what happened in rooms, for audit, flows and notifications
7. **Search** across a person's conversations, at a size that matters
8. **Backup.** The homeserver's data is saved and restored together with the workspace's. For an installation on PostgreSQL, look at a homeserver that stores there and say whether it is mature enough
9. **Size.** The SDK loads only when Chat is opened; the first script's budget holds

If it is a no, the provider is written on the workspace database behind the same contract, and steps M1.1 to M1.4 stay as they are.

Can run beside: anything. It needs nothing of the platform.

## M1.1: The provider

Needs: W4, W5, W7.

1. The contracts package: the model, `ChatProvider`, the capability and event definitions
2. Users and sessions on the homeserver for members; ending them when a member is suspended or removed
3. Conversations and their members carried over as rooms, membership and power levels
4. The event stream into audit, flows and notifications
5. Starting and supervising the homeserver; or using one whose address is given

Proves: Scenarios of its own for signing in, leaving and isolation between two organizations; AT-20 still passes without the module.

## M1.2: The client

Needs: M1.1.

1. Capture and measure Google Chat's screens, as [docs/ui/references.md](../../docs/ui/references.md) says
2. The list of conversations, a conversation, the composer
3. Direct and group conversations and spaces; threads, mentions, reactions
4. Read and unread; editing and removing a message; paging through history

Proves: End-to-end tests with two signed-in people; the comparison with Google Chat recorded in `docs/ui/`.

Can run beside: M1.3 once the contracts are merged.

## M1.3: Files, meetings, being told

Needs: M1.1.

1. The file card: a reference to Drive, opened by the reader's own permission; the question to the sender about giving access
2. The meeting card, which starts or joins a meeting of `modules/meet`
3. The launcher's count and the notifications

Proves: A reader without access to a file sees the card and cannot open the file.

## M1.4: Finding and keeping

Needs: M1.2.

1. Search across conversations
2. Retention by the organization's policy
3. The Admin page: whether the homeserver runs, its version and how much it stores; conversations and their members without their messages; the policy for encryption, federation and retention; when the last backup was made

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
