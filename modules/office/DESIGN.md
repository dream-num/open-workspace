# Office: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The editors are the client; the headless Univer, collaboration and conversion are the server.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface DocumentSession {                    // how an editor, a tool or a script works on a document
  facade: unknown;                             // Univer's Facade for the unit
  revision: string;
  commit(): Promise<string>;                   // through collaboration once W8 is there; a conditional save until then
}

interface BindingProvider {                    // for modules/sites
  query(context: ExecutionContext, binding: DataBinding): Promise<BoundData>;
  mutate(context: ExecutionContext, binding: DataBinding, change: BoundChange): Promise<void>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- The Univer Server SDK's own tables for collaboration and files, in the chosen database
- Snapshots are the content of files in Drive

## How it works

- One write path: a change is a Univer operation sent to the collaboration service, which orders, deduplicates and persists it before confirming. Tools and scripts join as participants through the headless Univer.
- The page's `IAuthzIoService` answers from the file's capabilities, so the SDK's own menus follow the same answer; the collaboration service checks each change on the server.
- An Office file is an import or an export of a stated version, never a second writable source.

## Interface

Follows Google Docs, Sheets and Slides entry by entry, measured; what the SDK cannot do is disabled with the reason. See `docs/ui/editor.md` and `docs/ui/menus/`.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Whether replacing the SDK's local `IAuthzIoService` covers every editor
