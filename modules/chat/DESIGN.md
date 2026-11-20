# Chat: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built.

The owner of the project proposed this design on 2026-11-20. It is adopted once the verification in the plan passes; if it does not, the provider is written here on the workspace database, behind the same contract.

## Layers

| Layer | Does |
| --- | --- |
| The Chat client | Direct and group conversations, spaces, threads, file cards, and behavior that matches the rest of the workspace |
| The Chat service | The workspace's own model of conversations, isolation between organizations, the rules, the link to files, notifications, and the capabilities for the API, MCP and flows |
| The Matrix provider | Carries accounts, sessions, members and operations over to Matrix, and hides which homeserver is used |
| `matrix-js-sdk` and Tuwunel | Sending and receiving, storing, history, keeping several devices in step, read receipts |

The SDK already does syncing, paging through history, queueing what is sent, retrying, showing a message before the server confirms it, and tracking rooms and members. That is the work this design does not have to do.

## Shape

`contracts/` (the model, `ChatProvider`, capability and event definitions), `server/` (the service and `providers/matrix/`), `client/` (the application; it alone loads `matrix-js-sdk`).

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

// A file in a message is a reference, never bytes.
interface FileCard { type: "org.openworkspace.file"; resource: ResourceRef; name: string }
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `chat_conversations` (resource, kind, name, the provider's room id)
- `chat_conversation_members` (conversation, user, role): what the workspace says; the homeserver is brought in line with it
- `chat_provider_users` (user, the provider's user id, state)
- `chat_stream` (how far the provider's events have been read)
- `notifications` (user, kind, resource, read)

**Messages are not here.** The homeserver is their one store, in its own database under the data directory. That is an exception to "one choice of database moves everything" ([decision 0004](../../docs/decisions/0004-postgresql.md)), and a backup has to take the homeserver's data together with the workspace's.

## How it works

- **Two ways in, one set of rules.** The client talks to the homeserver directly through the SDK, with a session the workspace issued for the signed-in person; that is a live channel beside the HTTP API, as collaboration is for documents. The API, MCP and flows go through the execution pipeline and then the provider.
- **Rules go one way: from the workspace to the homeserver.** Who is in a conversation and with which role is decided in the workspace and carried over as room membership and power levels. Rooms are by invitation only, registration on the homeserver is closed, its user directory shows nobody outside the organization, and federation is off.
- **Leaving ends access there too.** When a member is suspended or removed, the provider ends every session of theirs on the homeserver and takes them out of the rooms. How long that may take is stated and tested.
- **Files are cards.** A message carries a reference to a file in Drive. Opening it is checked against the reader's own permission. When a file is sent to a conversation whose members cannot all open it, the sender is asked whether to give them access, which is an ordinary grant and needs the right to share the file.
- **No end-to-end encryption.** The homeserver can read what it stores, so search, retention, flows, audit and Copilot's context work. The client says this plainly.
- **Where the homeserver runs.** By default the workspace starts Tuwunel itself, from a binary that comes with the product's install, with its data under the data directory and its address behind the workspace's own. An organization that runs its own homeserver gives its address instead. One homeserver serves one organization.
- **Being told.** Unread and read marks in a conversation come from the SDK. The launcher's count and notifications elsewhere come from the provider's events.

## Interface

Follows Google Chat: the list of conversations on the left, the conversation in the middle, the composer, threads at the side, the unread marks in the launcher. To be measured when built.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

Each is settled by the verification, step M1.0.

- How a signed-in person gets a session on the homeserver without signing in again: the provider logging in as an application service, the homeserver signing in against the workspace, or a signed token
- Whether Tuwunel's released binaries cover the platforms the product supports, development machines included
- Whether the homeserver gives the provider a stream of events, and whether its search is good enough
- How long ending someone's access takes
