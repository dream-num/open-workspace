# Decisions: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Preserves strict workspace isolation, single-authorization checks, and unconditional model-free operation (`P.3`, `Z.13`).

## Steps

1. **BP73 — The decision object, sources, and three accumulation paths (`done`):**
   - Declare `decisions.decision` and `decisions.proposal` grant resource kinds in `platform/core/src/grant.ts`.
   - Scaffold `modules/decisions` with `pnpm new:module decisions`.
   - Add paired SQLite and PostgreSQL migrations `705`–`707` (`decisions`, `decision_options`, `decision_option_versions`, `decision_materials`, `decision_actions`, `decision_source_links`, `decision_proposals`), repositories, `open.ts`, `tools/move.ts`, `move.test.ts`, and regenerated schema snapshots.
   - Implement `modules/decisions/server/` (`DECISIONS_PORT`, `DECISION_SOURCE_PORT`, capabilities across HTTP/MCP/CLI/Flows, declared events, Knowledge Graph `Decision`/`decidedIn` projection, `decisions.waiting` Part K attention kind).
   - Wire source integrations in Approvals, Pending Changes, Minutes, Flows, and Copilot runs (`Z.2`, `Z.14`).
   - Build the GM3 `modules/decisions/client/` app (`#/decisions`), proposed-decisions queue, no-model notice, and Chat `"Make this a decision"` action with paired EN + `zh-CN` catalogs.
   - Verify with dual-DB integration tests (`apps/api/src/decisions-bp73.test.ts`), upgrade drill, move test, and Playwright E2E (`tests/decisions-bp73.spec.ts`, `tests/no-model.spec.ts`, `tests/programs.spec.ts`, `tests/languages.spec.ts`).
2. **BP74 — Decision rights & delegated agent decisions (`planned`, migrations `720`–`721`).**
3. **BP75 — Decision brief, drafted rationale & precedents (`planned`, migrations `735`–`736`).**
4. **BP76 — Decision types Admin, reviews, retention/holds, learning & value measures (`planned`, migrations `740`–`742`).**
5. **BP83 — Time in decisions & smart-table execution plans (`planned`, migrations `765`–`767`).**
6. **BP84 — Policies in force & compliance acknowledgement (`planned`, migrations `770`–`772`).**
7. **BP89–BP92 — Decision evidence, one-click non-voting stances & forward-only extraction (`planned`).**
