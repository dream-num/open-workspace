# 0047 Time on Temporal: the runtime's own where it has one, `temporal-polyfill` where it does not

Date: 2026-11-22. Status: accepted. Settles "The Temporal implementation", open in [preparation.md](../preparation.md#4-decisions-still-open) for G4.

## Context

The globalization requirements ask for one time service with Temporal's types and its explicit conversions, native where the runtime has it and a verified compatible implementation where it does not, both run against the same tests (GLB-027, section 5.1, [design/globalization.md, section 6](../design/globalization.md#6-time-calendars-and-meetings)). `Date` is not used to read what a person or a program typed.

Where Temporal stands on 2026-11-22, the support matrix of the runtimes the workspace runs in:

| Runtime | Temporal | Time zone rules from |
| --- | --- | --- |
| Node 22.12 and later, the repository's minimum, and Node 24 | No | ICU in Node (full ICU, `process.versions.tz`: 2026e on the development machine) |
| Node 26 and later | Yes, without a flag | The same |
| Chrome and Edge 144 and later | Yes (the end-to-end tests run Chrome for Testing 153) | The browser's ICU |
| Firefox 139 and later | Yes | The browser's ICU |
| Safari | Not in a release we could confirm | The browser's ICU |

The candidates where the runtime has none:

| | `temporal-polyfill` 1.0.8 | `@js-temporal/polyfill` 0.5.1 |
| --- | --- | --- |
| License | MIT (its types `temporal-spec` Apache-2.0, `temporal-utils` MIT) | ISC, with `jsbi` (Apache-2.0) |
| Release | 1.0, following the standard's stage 4 | 0.x, the proposal's reference polyfill |
| Size | About 20 KB compressed in a page | About three times that |
| Time zone data | The runtime's `Intl` | The runtime's `Intl` |
| Native when present | Its main entry; `/implementation` is always the polyfill | No |

Writing the conversions by hand on `Intl.DateTimeFormat` alone was the third option. It works for the offsets, but it would be a second implementation of Temporal's disambiguation rules to keep right, which is what the requirement asks not to do.

## Decision

1. **The runtime's own Temporal first.** `platform/intl/src/time.ts` uses `globalThis.Temporal` where it exists.
2. **`temporal-polyfill` where it does not**, loaded with `import()` only then, so that a browser that has Temporal never downloads it. Node before 26 and Safari load it today. It takes its time zone rules from the runtime's `Intl`, so the polyfill adds no data and the rules in use are always the runtime's, reported with their version.
3. **One adapter, one set of tests.** Everything else in the workspace goes through the adapter's functions on the wire types of `platform/core/src/localization.ts` and `platform/core/src/time.ts`, never through Temporal objects, so the implementation can be changed without touching a module. The unit tests run the adapter on the polyfill's `/implementation` entry and, where the runtime has one, on the native Temporal; the end-to-end tests run it on Chrome's native one.
4. **The server is the authority.** An instant that is stored, a planned occurrence and a working-day deadline are worked out on the server, with the time zone database version recorded beside them. A browser works out what it shows, and what it shows is never sent back as a value.

## Consequences

- G4 adds `temporal-polyfill` to the root dependencies and a row to [licenses.md](../licenses.md).
- When the repository's minimum Node has Temporal (Node 26) and Safari ships it, the polyfill is loaded nowhere and can be removed in a commit of its own; nothing else changes.
- A runtime whose `Intl` lacks a time zone refuses to work in it, with the reason, rather than fall back to UTC (GLB-060, GAT-18).
