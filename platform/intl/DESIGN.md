# Intl runtime: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Messages, negotiation, formats and time are built; text is not.

## Shape

`@open-workspace/intl`, a platform package used by both sides. `src/messages.ts` (compile, format, the AST check), `src/negotiate.ts` (canonical tags, matching, fallback chains), `src/format.ts` (numbers, dates, currencies, lists, relative times by an explicit context), `src/time.ts` (the time adapter, `IClock`, conversions between the time types, the rules of the time zones and their release), `src/recurrence.ts` (RRULE and cron by local intent, event times, series and exceptions), `src/icalendar.ts` (VEVENT in and out), `src/business.ts` (working days by a business calendar's rules), `src/text.ts` (graphemes, segmentation, collation). `scripts/messages.mjs` at the root extracts messages and checks catalogs.

## Contracts

Time is settled, as built; the text service is still a sketch.

```ts
// The five types are the core's strings (platform/core/src/localization.ts), each with its schema there.
interface IClock { now(): Instant }
interface ZoneRules { version: string; offsetSeconds(zone: TimeZoneId, epochMs: number): number | undefined; zones(): TimeZoneId[] }
type LocalResolution =
  | { kind: "exact"; instant: Instant; offsetSeconds: number }
  | { kind: "skipped"; transition: Instant; offsetBefore: number; offsetAfter: number; shiftedForward: { local: LocalDateTime; instant: Instant } }
  | { kind: "repeated"; transition: Instant; earlier: { instant: Instant; offsetSeconds: number }; later: { instant: Instant; offsetSeconds: number } };
interface ITimeService {
  now(): Instant; today(zone: TimeZoneId): PlainDate;
  resolve(local: LocalDateTime, zone: TimeZoneId): LocalResolution;
  toInstant(local: LocalDateTime, zone: TimeZoneId, policy: DstPolicy): { instant?: Instant; applied: "exact" | "skip" | "shiftForward" | "earlier" | "later"; local?: LocalDateTime };
  toLocal(at: Instant, zone: TimeZoneId): LocalDateTime;
  dayBounds(date: PlainDate, zone: TimeZoneId): { start: Instant; end: Instant };
  zones(): TimeZoneId[]; databaseVersion(): string; runtime(): TimeRuntime; assertAuthoritative(): void;
}
function createTimeService(options?: { clock?: IClock; rules?: ZoneRules }): ITimeService;

type EventTime = { kind: "allDay"; start: PlainDate; end: PlainDate } | { kind: "zoned"; start: LocalDateTime; end: LocalDateTime; timeZone: TimeZoneId; dst: DstPolicy }
  | { kind: "floating"; start: LocalDateTime; end: LocalDateTime } | { kind: "instant"; start: Instant; end: Instant };
interface EventSeries { uid: string; time: EventTime; recurrence?: string; exdates?: string[]; rdates?: string[]; overrides?: { recurrenceId: string; time?: EventTime; cancelled?: true }[] }

interface ITextService { graphemes(text: string): number; compare(locale: LocaleTag, collation?: string): (a: string, b: string) => number }
```

## How it works

- The plural and select forms of a message follow the message's language; the numbers and dates inside it follow the format locale. The two are passed apart.
- A catalog is compiled into ASTs when it is built or published; formatting at run time does not parse.
- Formatters are cached per context and bounded.
- **The five kinds of time are five types** (GLB-027). Each is read by its own pattern, field by field, and refused when it is another kind: an instant without `Z`, a local time with an offset, a date that is no day of the calendar. `Date` is used only to hand `Intl` an instant; it parses nothing. Dates are counted on the proleptic Gregorian calendar in whole days, with no clock and no zone.
- **The rules of the zones are a value** (`ZoneRules`): the offset of a named zone at an instant, the zones there are, and the release of the IANA database. The default asks `Intl`; Node says the release (`process.versions.tz`), a browser does not, and is `unknown`. `withZoneChange` makes the rules another release would have, to compare what a change moves (GLB-034).
- **A local time in a zone** is found as Temporal finds it: the offsets a day before and a day after bracket any change, and an instant counts when the zone, asked at it, gives back the offset it was made with. One fits, none (the clocks skipped it) or two (they show it twice). `shiftForward` moves a skipped time on by the length of the gap, which is RFC 5545's reading and Temporal's `later`; `skip` gives no instant; `reject` refuses with the reason and the choices as the error's detail (GLB-030). Automation's default is skip and earlier (the core's `automationDstPolicy`), iCalendar's shiftForward and earlier (`icalendarDstPolicy`).
- **A runtime is checked before it is trusted** (GLB-059, GLB-060). `timeRuntime` compares the rules with offsets of the past that no release changes (Tokyo, Kolkata, Kathmandu, New York and Berlin around a change, Lord Howe's half hour). A service on rules that fail refuses every conversion with `unavailable`; `assertAuthoritative` also refuses rules of an unknown release, which is what scheduling asks. A zone that is not known is `invalid_input`; nothing ever falls back to the process's zone, which is not read at all.
- **What repeats is expanded on the wall clock** (GLB-031) and each occurrence becomes an instant afterwards, by its own day's rules and the series' policy. An occurrence is named by the local time its rule gave it (`recurrenceId`; a date for an all-day series, an instant for one kept in UTC): exceptions, single changes, cancellations and runs hang on that name, which no reader's zone and no release of the rules changes. RRULE covers FREQ from MINUTELY to YEARLY, INTERVAL, COUNT, UNTIL, BYDAY with positions, BYMONTHDAY, BYMONTH, BYHOUR, BYMINUTE, BYSETPOS and WKST; BYWEEKNO, BYYEARDAY, BYSECOND, SECONDLY and a yearly BYDAY without a month are refused by name. Cron is the five fields, with names, lists, ranges, steps and the usual macros.
- **All-day spans are dates with an exclusive end** (GLB-029), as `DTEND;VALUE=DATE` is. They have no instants until a day's bounds are asked for in a zone, and the formatters show a plain date without passing through any zone.
- **iCalendar** keeps the source's kind of time, zone, rule, exceptions, ids and every property that is not modelled, and lists what could not be kept as written. A zone is taken by its IANA name (RFC 7809): a VTIMEZONE is not read and none is written.
- **Working days** are data (`BusinessCalendarRules`): the week, hours in segments, holidays with their source, effective dates and exceptions, which win and are where a shifted working day lives. `calendarChanges` and `deadlineEffects` say what another version would move; nothing here rewrites a result (GLB-033).

## Open

- The adapter is this package's own code on `Intl`, built so because G4 was to add no dependency and neither Node 22 nor 24 has Temporal. The requirements name "one adapter for native support and for verified compatible implementations": whether to move to native Temporal when the runtimes have it, or to a published polyfill before that, is for a decision record. The interface was kept to what Temporal offers so that either can stand behind it.
- Sub-millisecond digits of an instant are accepted and dropped in arithmetic: instants are compared and written to the millisecond.
- Exporting iCalendar for a client that needs VTIMEZONE components (RFC 5545 asks for them; RFC 7809 lets them be left out): to be settled with the calendar's first outside provider.
- The browsers' part of the support matrix (which zones and which data each has) is G10's; in a browser the release of the time zone data is `unknown`, so the page shows times and the server plans them.
