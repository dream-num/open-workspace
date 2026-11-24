# Localization: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md). The steps are in [PLAN.md](PLAN.md).

## Shape

`contracts/` (`MessageCatalogManifest`, `TranslationOverride`, the capability and event definitions), `server/` (the definitions, the resolver, the catalog registry and publishing), `client/` (Settings, Admin contributions, loading packs, direction).

## Contracts

The [settings contracts](../../platform/core/src/localization-settings.ts) define the personal capabilities and the versioned change event. The `LOCALIZATION` token takes an organization and optional person and returns a context. Admin uses its existing configuration capabilities for organization defaults and deployment reads.

The [language pack contracts](../../platform/core/src/language-packs.ts) (G3.2) define an organization's pack of one interface language and its versions, the `localization.catalog.*` capabilities and the `localization.catalog.published` event. They take the place of the `MessageCatalogManifest` and `TranslationOverride` the requirements name:

```ts
interface PackEntry { source: string; text: string; reviewed: boolean }          // by message id
interface LanguagePackVersion {
  locale: LocaleTag; version: number; kind: "override" | "managed"; hash: string; // SHA-256 of the entries
  entries: number; reviewed: number; glossary?: string; restores?: number; publishedBy: string; publishedAt: Instant;
}
```

The repository contract is `LANGUAGE_PACK_REPOSITORY` in `platform/server-core/src/language-packs.ts`, beside the glossaries'; the SQL is `platform/database/src/*/language-packs.ts` (migration 201). The checks are `platform/intl/src/packs.ts`, used by the server and by the Admin page.

## How it works

- Each field is resolved on its own: person, installation, organization, deployment, product. A lock stops the layers below it. A field the person never set is inherited, not copied.
- Details that the person did not set (calendar, numbering system, week rule) come from the format region that results, so changing the region does not leave stale details behind.
- Each localization resolution reads the stored settings and their versions from one database snapshot. The resolver reuses the runtime-derived details for the same language, format region and time zone in a bounded cache.
- Personal settings are scoped to the verified organization and person together. Each preference change set checks its versions and writes its history and one outbox event in the same transaction. Clearing an override keeps only its version so a stale write still conflicts.
- The context is resolved from the verified session and stored in the task's existing actor metadata when it is queued. The worker checks the actor's permissions again and uses the stored context. Tasks saved before G2 use the product defaults.
- The device zone is an input to personal display when the saved mode is on and the time zone is open. The request and task context uses the configured zone. The sign-in page gets the deployment's public language list and Settings offers device suggestions for fields the caller has never set.
- A pack is published atomically with its hash; clients cache by organization and version, so an old load never replaces a newer language.
- **Language packs (G3.2).** An organization's pack of a language is a list of versions; a version is added in one transaction with its `localization.catalog.published` event, and never changed. Publishing names the version it replaces (`expectedVersion`); of two administrators publishing at once the one who read the older version is refused as `conflict` (GAT-08). A rollback publishes an earlier version's texts again as a new version that records which one it `restores`. Each entry keeps the English source it was written for; the server checks the entry's ICU syntax, that its arguments equal its source's, that it adds no markup and is not empty, and, with a glossary, that the glossary's terms are used (warnings only). The server does not hold the page's catalogs, which are the client packages'; so the page uses an entry only while its source is still the release's English for that id, and passes over (and records) one whose source changed since (GLB-024). Ids the release does not have show nowhere.
- **Which texts win (GLB-023).** The organization's current pack of the context's interface language, then the release's catalog of the language, then the fallback chain. The context's `catalogRevision` is `bundled` or `pack:<locale>:<version>:<hash>`; the page fetches that version with `localization.catalog.texts`, keyed by organization and revision, together with the language's catalogs, and shows only the latest view asked for (GAT-11). An open page reads its context again on `localization.catalog.published`.
- **Kinds.** A pack of a language the release translates completely (English, Simplified Chinese) is an `override`. Any other language's pack is `managed` and is taken only with `WORKSPACE_I18N_CATALOG_MODE=managed`; when a deployment stops managing packs, such a pack stops counting in the context and cannot be published again.
- **Coverage (GAT-03).** Counted on the Admin page against the English the page has: a language is `complete` only when every message has a reviewed text for its current source, `partial` when some do, `fallback` when none. A text written for an older source counts as missing.
- Univer's texts are not in these catalogs. The office module hands Univer the interface language, and Univer loads its own pack.

## Open

- Settled: English and Simplified Chinese first; the other 17 in place and falling back to English, finalized at once later ([decision 0009](../../docs/decisions/0009-globalization-baseline.md))
- **Offering a language from a managed pack.** A `managed` pack is stored, checked and shown in Admin, but its language is not offered to people: the setting `localization.uiLocale` and the page's language menus offer only languages the release translates. Offering one needs the server to know when a pack is complete, which needs the release's English catalogs on the server; today they are in the client packages only. Whether to ship the catalogs' sources to the server (built with the release) or to trust a pack an administrator marks complete is a question for the owner (G3.2).
- **Which messages are overridable.** Every page message is a product text, so every one may be overridden; ids of capabilities, error codes, actions and settings are not messages and never in a pack. A per-message declaration that some texts are not overridable (legal notices, for instance) is not built.
- **The 17 languages (G3.2 step 3).** Their texts need translators and a review by people (GLB-024, decision 0009); an agent's translation would be a draft. A managed pack is the vehicle: translate, publish as drafts, review, then move the reviewed packs into the release's catalogs and set their state.
