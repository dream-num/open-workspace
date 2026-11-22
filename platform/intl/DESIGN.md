# Intl runtime: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Messages, negotiation, formats and time are built; text is not.

## Shape

`@open-workspace/intl`, a platform package used by both sides. `src/messages.ts` (compile, format, the AST check), `src/negotiate.ts` (canonical tags, matching, fallback chains), `src/format.ts` (numbers, dates, currencies, lists, relative times by an explicit context), `src/time.ts` (the Temporal adapter, `IClock`, conversions between the time types, the time zone database version), `src/days.ts` (days of the ISO calendar as integers), `src/recurrence.ts` (RRULE by local intent), `src/schedule.ts` (zoned schedules), `src/business.ts` (working days), `src/text.ts` (graphemes, segmentation, collation). `scripts/messages.mjs` at the root extracts messages and checks catalogs.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
function negotiate(requested: LocaleTag[], supported: LocaleTag[], chains: FallbackChains): { locale: LocaleTag; trace: ResolutionTrace[] };
function formatMessage(catalogs: Catalog[], id: string, params: MessageParams, context: LocalizationContext): string;
interface IClock { now(): Instant }   // the wire type; nothing outside time.ts holds a Temporal object
interface TimeService {
  resolve(local: LocalDateTime, zone: TimeZoneId, policy?: DstPolicy): LocalTimeResolution;   // exact, skipped or repeated, and the choice
  toInstant(local: LocalDateTime, zone: TimeZoneId, policy: DstPolicy): Instant | undefined;   // refused with precondition_failed when the policy says reject
  toLocal(instant: Instant, zone: TimeZoneId): LocalDateTime;
  zones(): TimeZoneId[];
  environment(): TimeEnvironment;   // native or polyfill, the time zone database version where the runtime tells it
}
function expand(set: RecurrenceSet, window): string[];   // local starts, the occurrence's identity
function plannedOccurrences(schedule, from, to): PlannedOccurrence[];   // keyed by schedule and local time
function addWorkingDays(calendar: BusinessCalendar, from: PlainDate, days: number): WorkingDayDeadline;
interface ITextService { graphemes(text: string): number; compare(locale: LocaleTag, collation?: string): (a: string, b: string) => number }
```

## How it works

- Time goes through one adapter (`time.ts`) on the core's wire types: the runtime's own Temporal where it has one, `temporal-polyfill` loaded with `import()` where it does not ([decision 0047](../../docs/decisions/0047-temporal-native-first.md)). The tests run the adapter on both where the runtime has both.
- A local time meets a zone only in `resolve`: once, skipped or repeated, with every instant it can mean, and the instant a policy chooses. A person's appointment refuses to guess; automation skips a skipped time and takes the earlier of a repeated one (GLB-030).
- A repeating rule is expanded on the calendar and the clock into local times, and each then meets the zone; the local start is the occurrence's identity and its key, so a change of offset or of the zone rules moves an instant and never makes a second occurrence (GLB-031, GLB-032).
- Dates are counted as integers from 1970-01-01 (`days.ts`): a plain date needs no zone and no `Date`.

- The plural and select forms of a message follow the message's language; the numbers and dates inside it follow the format locale. The two are passed apart.
- A catalog is compiled into ASTs when it is built or published; formatting at run time does not parse.
- Formatters are cached per context and bounded.

## Open

- Personal working hours and resource calendars beside the organization's business calendars (GLB-033): the type holds one calendar's days and hours, and who a calendar applies to is the calendar module's to say
