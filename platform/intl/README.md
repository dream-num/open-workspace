# Intl runtime

What turns a localization context into text people read: messages, language negotiation and fallback, the formatting of numbers, dates, currencies and lists, time with Temporal's semantics and an injectable clock, and the text services (graphemes, segmentation, collation). It runs in the browser, in Node, in the worker and in the CLI, and depends on no interface framework.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | G1, G3, G4, G5, in the [roadmap](../../docs/roadmap.md#globalization) |
| Requirements | GLB-007, GLB-010, GLB-019 to GLB-021, GLB-027, GLB-034, GLB-045, GLB-047 |
| Read first | [Globalization](../../docs/design/globalization.md), [decision 0009](../../docs/decisions/0009-globalization-baseline.md) |
| Depends on | `platform/core` |
| Today | `platform/intl/src`: negotiation and fallback chains that keep the script (`negotiate.ts`), the context worked out from the settings that won (`context.ts`), formatters by an explicit context (`format.ts`), and ICU messages (`messages.ts`): formatting, the arguments of a message, and the comparison of a translation with its source. Time (G4): the Temporal adapter, native or `temporal-polyfill` by [decision 0047](../../docs/decisions/0047-temporal-native-first.md), with `IClock`, strict reading of the wire forms, local times resolved in a zone by a policy for daylight saving time and the runtime's time zone database version (`time.ts`); days of the ISO calendar as numbers (`days.ts`); RRULE expansion by local intent (`recurrence.ts`); zoned schedules with planned occurrences, their keys, missed runs and recalculation on new zone rules (`schedule.ts`); working days on a business calendar by version (`business.ts`). The page negotiates its language and formats its messages with them; the calendar uses time on both sides. Text comes with G5. |

## Owns

- Compiling and formatting ICU messages (FormatJS `intl-messageformat`), and refusing a message whose syntax or placeholders are wrong
- Negotiating a language within a supported list, and the fallback chains that keep the script
- Formatting by an explicit format locale and time zone, never by the runtime's defaults
- The time adapter: Temporal's types and conversions, native or through a published polyfill, and `IClock`
- Graphemes, word segmentation and collation through `Intl`, behind interfaces a provider can replace

## Offers to others

- `formatMessage`, `negotiate`, `fallbackChain`, the formatters, `ITimeService`, `IClock`, `ITextService`, and the tokens to bind them

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| G1 | The package, its kind in the dependency check, negotiation and fallback, the support matrix of the runtimes it runs in | done for Node; the browsers' matrix comes with G10 |
| G3 | Messages: compiling, formatting, the extraction script, the check that fails a build on a text without an id | done: `messages.ts` and `scripts/messages.mjs` in `pnpm check` |
| G4 | Time: the adapter, `IClock`, the time types' conversions, the check of the time zone database version; recurrence, zoned schedules and business calendars | done: `time.ts`, `days.ts`, `recurrence.ts`, `schedule.ts`, `business.ts`, tested in `time.test.ts` (GAT-13 to GAT-18) |
| G5 | Text: graphemes, segmentation, collation | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No process-wide current language, format or time zone: everything is passed
- `Date` parsing is not used for anything a person or a program typed
- No interface framework, no editor code, nothing that needs a browser to load
