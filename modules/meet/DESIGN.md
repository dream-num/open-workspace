# Meet: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The media engine is mediasoup, an npm package that brings its own prebuilt worker.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface Meeting { ref: ResourceRef; code: string; host: Id<"user">; startsAt?: number; allow: { guests: boolean; recording: boolean } }

interface MediaProvider {                      // mediasoup first; LiveKit possible for large installations
  createRoom(meeting: ResourceRef): Promise<MediaRoom>;
  admit(room: MediaRoom, participant: Participant): Promise<TransportOffer>;
  close(room: MediaRoom): Promise<void>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `meetings`, `meeting_participants` (meeting, user or guest, joined, left)
- `meeting_recordings` (meeting, file ref)

## How it works

- Signaling goes over the live channel of `modules/chat`; media goes peer to server over UDP, with a relay for networks that block it.
- Who may join is decided by the meeting; who may open a file shown in it is decided by the file.

## Interface

Follows Google Meet: the lobby before joining, the grid of people, the bar of controls at the bottom, the side panel for people and chat.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- The relay for blocked networks; recording
