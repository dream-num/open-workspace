# Mail: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface MailProvider { supports: { send: boolean; search: boolean; push: boolean }; list(context, query): Promise<Page<MailThread>>; send(context, draft): Promise<void> }
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `mail_connections` (user, provider, credential reference)

## How it works

- The mailbox stays where it is; the module reads and sends through the person's own authorization.

## Interface

Follows Gmail: the side column of labels, the list of threads, the reading pane, the composer.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- The first provider
