# Localization: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md). The steps are in [PLAN.md](PLAN.md).

## Shape

`contracts/` (`MessageCatalogManifest`, `TranslationOverride`, the capability and event definitions), `server/` (the definitions, the resolver, the catalog registry and publishing), `client/` (Settings, Admin contributions, loading packs, direction).

## Contracts

The [settings contracts](../../platform/core/src/localization-settings.ts) define the personal capabilities and the versioned change event. The `LOCALIZATION` token takes an organization and optional person and returns a context. Admin uses its existing configuration capabilities for organization defaults and deployment reads. The catalog design below belongs to G3.2.

```ts
interface MessageCatalogManifest {
  module: string; contractVersion: number; locale: LocaleTag;
  hash: string; release: string; state: "complete" | "partial" | "fallback";
}
```

## How it works

- Each field is resolved on its own: person, installation, organization, deployment, product. A lock stops the layers below it. A field the person never set is inherited, not copied.
- Details that the person did not set (calendar, numbering system, week rule) come from the format region that results, so changing the region does not leave stale details behind.
- Each localization resolution reads the stored settings and their versions from one database snapshot. The resolver reuses the runtime-derived details for the same language, format region and time zone in a bounded cache.
- Personal settings are scoped to the verified organization and person together. Each preference change set checks its versions and writes its history and one outbox event in the same transaction. Clearing an override keeps only its version so a stale write still conflicts.
- The context is resolved from the verified session and stored in the task's existing actor metadata when it is queued. The worker checks the actor's permissions again and uses the stored context. Tasks saved before G2 use the product defaults.
- The device zone is an input to personal display when the saved mode is on and the time zone is open. The request and task context uses the configured zone. The sign-in page gets the deployment's public language list and Settings offers device suggestions for fields the caller has never set.
- A pack is published atomically with its hash; clients cache by organization and version, so an old load never replaces a newer language.
- Univer's texts are not in these catalogs. The office module hands Univer the interface language, and Univer loads its own pack.

## Open

- Settled: English and Simplified Chinese first; the other 17 in place and falling back to English, finalized at once later ([decision 0009](../../docs/decisions/0009-globalization-baseline.md))
