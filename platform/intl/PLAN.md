# Intl runtime: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## G1: The package

Needs: W2.

1. The package and its kind in `scripts/boundaries.mjs`: a platform package both sides may depend on, which itself depends only on the core
2. Canonical tags, negotiation within a supported list, fallback chains that keep the script
3. The support matrix: which formats, calendars and numbering systems each runtime has, checked by a test. Done for Node in `intl.test.ts`; the browsers' is part of G10

Proves: GAT-04 for tags and support; GAT-10 for the chain.

## G3: Messages

Needs: G1.

1. Compiling and formatting with `intl-messageformat`; refusing wrong syntax, wrong placeholders and markup that is not registered. Done in `messages.ts`: markup is never interpreted, and `compareCatalogs` reports a translation's missing, extra and unparsable messages and changed arguments
2. The extraction script and the check in `pnpm check`. Done: `scripts/messages.mjs` refuses an id in no catalog, a message nobody uses, and words shown without an id
3. The checks of a language pack (G3.2). Done in `packs.ts`: an entry's id, syntax, arguments against its own source, added markup and empty text refuse it; a glossary's terms not used warn; `coverage` counts a language complete only with a reviewed text of the current source for every message

Proves: GAT-09.

## G4: Time

Needs: G1.

1. The time adapter. Done in `time.ts`, on `Intl`, with no dependency: Temporal is in neither Node 22 nor 24, so there is one implementation and one set of tests; native Temporal or a polyfill behind the same interface is open in the design
2. `IClock`, conversions between the time types, the policies for local times that do not exist or happen twice. Done in `time.ts`; recurrence by local intent, event times and series in `recurrence.ts`; iCalendar in `icalendar.ts`; working days in `business.ts`
3. The time zone database version, reported and checked. Done: `timeRuntime`, `assertAuthoritative`, and `withZoneChange` for comparing two releases

Proves: GAT-13 to GAT-16 together with the calendar and automation modules; GAT-18. The tests are `time.test.ts`, `recurrence.test.ts`, `icalendar.test.ts` and `business.test.ts`, each case named by its scenario.

## G5: Text

Needs: G1.

1. Graphemes, segmentation and collation, with tests in Chinese, Japanese, Korean, Arabic and with emoji sequences. Done in `text.ts`, with the direction of a text and its isolation
2. Search per content language over a derived index, with aliases. Done in `search.ts`
3. Page cursors bound to their sort context. Done in `paging.ts`
4. The font manifest and the families per script. Done in `fonts.ts`, tested with a stand-in manifest; no font ships with this step

Proves: GAT-24, GAT-25 together with the client core; GAT-26 together with Drive. The tests are `text.test.ts`, `search.test.ts`, `paging.test.ts` and `fonts.test.ts`, each case named by its scenario.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
