# Localization: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built.

## Shape

`contracts/` (`MessageCatalogManifest`, `TranslationOverride`, the capability and event definitions), `server/` (the definitions, the resolver, the catalog registry and publishing), `client/` (Settings, Admin contributions, loading packs, direction).

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface MessageCatalogManifest {
  module: string; contractVersion: number; locale: LocaleTag;
  hash: string; release: string; state: "complete" | "partial" | "fallback";
}
interface ILocalizationService {
  resolve(subject: { organization: string; user?: string; installation?: string }): { context: LocalizationContext; trace: ResolutionTrace[] };
}
```

## How it works

- Each field is resolved on its own: person, installation, organization, deployment, product. A lock stops the layers below it. A field the person never set is inherited, not copied.
- Details that the person did not set (calendar, numbering system, week rule) come from the format region that results, so changing the region does not leave stale details behind.
- The context is resolved once per request from the verified session, and stored with a task when it is queued.
- A pack is published atomically with its hash; clients cache by organization and version, so an old load never replaces a newer language.
- Univer's texts are not in these catalogs. The office module hands Univer the interface language, and Univer loads its own pack.

## Open

- Settled: English and Simplified Chinese first; the other 17 in place and falling back to English, finalized at once later ([decision 0009](../../docs/decisions/0009-globalization-baseline.md))
