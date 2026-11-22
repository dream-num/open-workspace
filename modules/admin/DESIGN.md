# Admin: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`server/` (the capabilities), `client/` (the console). What both use, the definition of a setting and what the service answers about one, is in `platform/core/src/configuration.ts`; a `contracts/` package comes with the first model only Admin has.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface AdminContribution {
  module: string;
  groups: { id: string; title: string; keys: string[] }[];          // settings, as forms generated from their schemas
  actions?: { capability: string; title: string }[];                // "test this connection"
  pages?: { id: string; title: string; load: () => Promise<Component> }[];
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Uses `config_values`, `secrets` and `audit` of the server core

## How it works

- A setting is shown with its description, default, value, value in effect, source, lock and reason, and saved with the version it was read at.
- A secret is shown as set or not set, never as its value.
- None of these capabilities is offered to MCP unless an administrator opens it.

## Interface

Follows the Google Admin console: the left navigation, the cards of the home page, the list and detail pages. To be measured when built.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## The developer page (X5)

Apps › Developers (`client/developer.tsx`), a tab each, every list a capability the page calls as the administrator: the catalog (`GET /workspace-api/capabilities`, with the ways in each is served on, the reason for each one left out, whether it can run now, and on opening a row its description, effect, scopes and schemas; a link to the OpenAPI description), the events (`workspace.eventtype.list`, each with whether the organization has its module on and its data's schema), the apps (`identity.client.list` with the subscriptions each keeps; with accounts only), and the subscriptions (`workspace.subscription.list`, and for the one opened `workspace.delivery.list`, `workspace.subscription.test` and `.update` to pause and resume).

## Open

- Where the developer page sits: Google's console has no such page; its API controls are under Security, and Google Cloud's consoles have "APIs & Services". It is under Apps, beside the services it describes, as "Developers"; the owner may prefer Security.

- Which roles see which pages, once organizations have administrators of their own (W4, W5)
- Pages and actions a module contributes beyond its settings, such as "test this connection" (ADM-02); the contribution point is made with the first module that needs one
