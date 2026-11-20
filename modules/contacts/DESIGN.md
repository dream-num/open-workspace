# Contacts: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface ContactsProvider { supports: { write: boolean }; search(context, text): Promise<Page<Contact>> }
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `contacts` (workspace, owner, name, addresses, source)

## How it works

- A contact is not a member and cannot sign in.

## Interface

Follows Google Contacts: the list, the detail pane, the merge suggestions.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Sources to merge
