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

Proves: GAT-09.

## G4: Time

Needs: G1.

1. The Temporal adapter, native or polyfilled, with one set of tests for both. Done: `time.ts`, [decision 0047](../../docs/decisions/0047-temporal-native-first.md)
2. `IClock`, conversions between the time types, the policies for local times that do not exist or happen twice. Done
3. The time zone database version, reported and checked. Done: `environment()`, and `recalculate` in `schedule.ts` for future local times on new rules
4. Recurrence by local intent, zoned schedules with planned occurrences and their keys, working days on business calendars. Done: `recurrence.ts`, `schedule.ts`, `business.ts`

Proves: GAT-13 to GAT-16 together with the calendar and automation modules; GAT-18.

## G5: Text

Needs: G1.

1. Graphemes, segmentation and collation, with tests in Chinese, Japanese, Korean, Arabic and with emoji sequences

Proves: GAT-24, GAT-25 together with the client core.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
