# Chat: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface Room { ref: ResourceRef; kind: "direct" | "group" | "space"; name?: string }
interface Message { id: string; room: ResourceRef; author: Id<"user">; text: string; attachments: ResourceRef[]; replyTo?: string; at: number; editedAt?: number }

interface LiveChannel {                        // offered to every module
  publish(context: ExecutionContext, topic: string, event: unknown): Promise<void>;
  subscribe(context: ExecutionContext, topics: string[]): AsyncIterable<unknown>;   // only topics the caller may read
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `chat_rooms`, `chat_members` (room, user, role, last read)
- `chat_messages`
- `notifications` (user, kind, resource, read)

## How it works

- A message is stored, then published on the room's topic; unread counts come from the last-read mark.
- An attachment is a reference to a file and grants nothing: the reader needs their own access.
- The live channel is a WebSocket in the API process first, and a Rust gateway when measurement asks for one.

## Interface

Follows Google Chat: the list of conversations on the left, the conversation in the middle, the composer, threads, the unread marks in the launcher.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Message retention; search
