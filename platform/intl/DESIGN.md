# Intl runtime: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built.

## Shape

`@open-workspace/intl`, a platform package used by both sides. `src/messages.ts` (compile, format, the AST check), `src/negotiate.ts` (canonical tags, matching, fallback chains), `src/format.ts` (numbers, dates, currencies, lists, relative times by an explicit context), `src/time.ts` (the Temporal adapter, `IClock`, conversions between the time types, the time zone database version), `src/text.ts` (graphemes, segmentation, collation). `scripts/messages.mjs` at the root extracts messages and checks catalogs.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
function negotiate(requested: LocaleTag[], supported: LocaleTag[], chains: FallbackChains): { locale: LocaleTag; trace: ResolutionTrace[] };
function formatMessage(catalogs: Catalog[], id: string, params: MessageParams, context: LocalizationContext): string;
interface IClock { now(): Temporal.Instant }
interface ITimeService {
  toInstant(local: Temporal.PlainDateTime, zone: TimeZoneId, policy: "reject" | "earlier" | "later" | "skip" | "shiftForward"): Temporal.Instant;
  zones(): TimeZoneId[];
  databaseVersion(): string;
}
interface ITextService { graphemes(text: string): number; compare(locale: LocaleTag, collation?: string): (a: string, b: string) => number }
```

## How it works

- The plural and select forms of a message follow the message's language; the numbers and dates inside it follow the format locale. The two are passed apart.
- A catalog is compiled into ASTs when it is built or published; formatting at run time does not parse.
- Formatters are cached per context and bounded.

## Open

- Which Temporal polyfill, decided by the support matrix in G4: both published ones are candidates
