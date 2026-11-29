# Intl runtime

What turns a localization context into text people read: messages, language negotiation and fallback, the formatting of numbers, dates, currencies and lists, time with Temporal's semantics and an injectable clock, recurrence, iCalendar and working days, and the text services (graphemes, segmentation, collation). It runs in the browser, in Node, in the worker and in the CLI, and depends on no interface framework.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | G1, G3, G4, G5, in the [roadmap](../../docs/roadmap.md#globalization) |
| Requirements | GLB-007, GLB-010, GLB-019 to GLB-021, GLB-027 to GLB-031, GLB-033, GLB-034, GLB-043 to GLB-045, GLB-047, GLB-048 |
| Read first | [Globalization](../../docs/design/globalization.md), [decision 0009](../../docs/decisions/0009-globalization-baseline.md) |
| Depends on | `platform/core` |
| Today | `platform/intl/src`: negotiation and fallback chains that keep the script (`negotiate.ts`), the context worked out from the settings that won (`context.ts`), formatters by an explicit context (`format.ts`), and ICU messages (`messages.ts`): formatting, the arguments of a message, and the comparison of a translation with its source; the checks of a language pack's entries and the coverage of a language against the release's English (`packs.ts`, G3.2). The page negotiates its language and formats its messages with them. Time is built (G4): the five kinds of time read and written by their own patterns, calendar arithmetic, a clock and zone rules that are passed, local times resolved in a zone with the policies for skipped and repeated hours, and the check of the runtime's time zone data (`time.ts`); RRULE and cron expanded by local intent, events in four kinds of time, series with exceptions (`recurrence.ts`); VEVENT read and written (`icalendar.ts`); working days by a business calendar's rules (`business.ts`). The automation and calendar modules use them on the server; the page formats plain dates with them. The adapter is this package's own on `Intl`, since no runtime here has Temporal. Text is built (G5), on `Intl.Segmenter` and `Intl.Collator` behind a provider that can be replaced, with no dependency: lengths, cuts and cursor steps in graphemes, words by their language, a collation that names its locale, rules and the release of its data, the direction of a text and its isolation inside another (`text.ts`); search by the rules of a text's own language over a derived index, with aliases as entries of their own (`search.ts`); page cursors bound to their sort context and refused as `cursor_expired` in another (`paging.ts`); a deployment's font manifest, the scripts a reader needs and the stack of families they are drawn with (`fonts.ts`). Drive's server and the page use them. |

## Owns

- Compiling and formatting ICU messages (FormatJS `intl-messageformat`), and refusing a message whose syntax or placeholders are wrong. Plural and ordinal choices follow the language of the catalog entry. Numbers, dates and times inside it follow the reader’s formatting preferences
- Negotiating a language within a supported list, and the fallback chains that keep the script
- Formatting by an explicit format locale and time zone, never by the runtime's defaults
- The time adapter: the five kinds of time and their conversions with Temporal's semantics, `IClock`, and the rules of the time zones as a value that is passed
- Recurrence by local intent (RRULE, cron), the kinds of time an event has, series and their exceptions, and their exchange as iCalendar
- The calculations on a business calendar's rules: working days, holidays, exceptions, and what a change of them moves
- Graphemes, word segmentation and collation through `Intl`, behind interfaces a provider can replace
- Search rules per content language, the derived index of a text and its aliases; the original text is never changed
- Page cursors bound to a sort context: the collation, its data's release, the direction and the question
- The font manifest of a deployment and the choice of families per script, with the system's fonts behind them

## Offers to others

- `formatMessage`, `negotiate`, `fallbackChain`, the formatters
- `./packs`: `checkEntry`, `checkEntries`, `canonicalEntries`, `coverage`, `glossaryFits`
- `./text`: `ITextService`, `createTextService` and `text`, the service on the runtime's data; `TextProvider` and `intlTextProvider`; `Collation`, `byCodeUnit`; `baseDirection`, `hasRightToLeft`, `isolate`, `hasDirectionControls`, `withoutDirectionControls`
- `./search`: `searchRules`, `contentLanguage`, `indexText`, `searchQuery`, `AliasProvider`
- `./paging`: `sortContext`, `encodeCursor`, `decodeCursor`, `pageOf`, `CURSOR_EXPIRED`
- `./fonts`: `parseFontManifest`, `scriptOf`, `scriptsIn`, `scriptOrder`, `fontStack`, `withFallbacks`, `fontFaceRules`, `fontInventory`, `systemFonts`
- `./time`: `ITimeService` and `createTimeService`, `IClock`, `systemClock` and `fixedClock`, `ZoneRules`, the parsers and writers of the five types, `timeRuntime`. Its token for the server is `TIME` in `platform/server-core`
- `./recurrence`: `parseRecurrence`, `localOccurrences`, `zonedOccurrences`, `parseCron`, `cronOccurrences`, `planOccurrence`, `EventTime`, `EventSeries`, `expandSeries`, `overrideOccurrence`, `splitSeries`
- `./icalendar`: `importICalendar`, `exportICalendar`
- `./business`: `BusinessCalendarRules` and its schema, `dayStatus`, `addWorkingDays`, `calendarChanges`, `deadlineEffects`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| G1 | The package, its kind in the dependency check, negotiation and fallback, the support matrix of the runtimes it runs in | done for Node; the browsers' matrix comes with G10 |
| G3 | Messages: compiling, formatting, the extraction script, the check that fails a build on a text without an id | done: `messages.ts` and `scripts/messages.mjs` in `pnpm check` |
| G4 | Time: the adapter, `IClock`, the time types' conversions, the check of the time zone database version; recurrence, iCalendar and working days for the calendar and automation | done: `time.ts`, `recurrence.ts`, `icalendar.ts`, `business.ts`, each with its tests named by GAT-13 to GAT-18. Node only; the browsers' matrix comes with G10 |
| G5 | Text: graphemes, segmentation, collation | done: `text.ts`, `search.ts`, `paging.ts`, `fonts.ts`, each with its tests named by GAT-23 to GAT-26, in Chinese, Japanese, Korean, Arabic and with emoji sequences. Node only; the browsers' matrix comes with G10 |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No process-wide current language, format or time zone: everything is passed
- `Date` parsing is not used for anything a person or a program typed, and nothing reads the process's own time zone: a zone is always named
- A zone that is not known is refused; nothing falls back to the server's
- No interface framework, no editor code, nothing that needs a browser to load
- The length of a JavaScript string never stands for a number of characters, and no id is ordered or folded by a language's rules (`byCodeUnit`)
