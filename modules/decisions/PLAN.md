# Decisions: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## Discovery for search (BP89)

Check startup with one million decisions. Test the first probe, a 500-item boundary, another organization and an exact final page in `server/knowledge-decision-anchor.test.ts`.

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
5. **BP83 — Time in decisions & smart-table execution plans (Lite `done` with migration `815`; the rest `planned`).**
6. **BP84 — Policies in force & compliance acknowledgement (Lite `done` with migrations `820`–`821`; the rest `planned`).**
7. **BP89 — Evidence in decisions, PROV-O lineage, option-version learning labels, live source-rights redaction & `decision` anchor kind (`done`, migrations `715`–`717`):**
   - Paired SQLite and PostgreSQL migrations `715`–`717` (`decision_evidence`, bitemporal & option-version indexes, `decision_recommendation_labels`), `platform/database/src/decisions-evidence.ts`, `open.ts`, `move.test.ts`, and updated schema snapshots.
   - Isolated evidence server files (`evidence-repository.ts`, `evidence-service.ts`, `evidence-capabilities.ts`, `evidence-routes.ts`, `knowledge-decision-anchor.ts`), `DECISION_EVIDENCE_PORT`, `decisions.evidence.*` capabilities & events across HTTP/MCP/CLI/Flows, and canonical `decision` `PassageAnchor` producer/resolver.
   - GM3 `DecisionEvidencePanel.tsx`, `knowledge-navigation.ts`, `"My inferred positions"` view, `"Modified, then adopted"` version badges, and paired EN + `zh-CN` catalogs.
   - Verified with dual-DB integration tests (`apps/api/src/decisions-evidence-bp89.test.ts`), `upgrade-drill.test.ts`, `move.test.ts`, `scripts/anchors.test.mjs`, and Chrome E2E (`tests/decisions-evidence-bp89.spec.ts`).
8. **BP90 — One-click non-voting stances (`done`, migrations `730`–`731`).**
9. **BP91 — `"Use as evidence"` in every app's menus without a model (`planned`).**
10. **BP92 — Forward-only evidence extraction batched owner intake (`done`, migrations `750`–`751`):**
    - Paired SQLite and PostgreSQL migrations `750`–`751` (`evidence_extraction_places`, `evidence_extraction_runs`, `evidence_extraction_batches`) in `platform/database/src/evidence-extraction.ts`, wired into `open.ts`, `schema/index.ts`, `move.test.ts`, and regenerated schema snapshots.
    - Isolated intake files (`extraction-intake.ts`, `extraction-capabilities.ts`, `extraction-routes.ts`), `DECISION_EXTRACTION_INTAKE_PORT`, `decisions.extraction.inbox` capability & REST routes, Part K `decisions.extraction.batched` single-item window batching, and `decisions.extraction.batched` event.
    - GM3 `ExtractionProposalsBanner.tsx` (hidden when `!useModelsConfigured()` or count === 0; expands basis, confidence %, `"Inferred — does not count as anyone's position"` notice, and Confirm/Reject buttons) with paired EN + `zh-CN` catalogs.
    - Verified with dual-DB integration tests (`apps/api/src/evidence-extraction-bp92.test.ts`), `decisions-evidence-bp89.test.ts`, `upgrade-drill.test.ts`, `move.test.ts`, and Chrome E2E (`tests/evidence-extraction-bp92.spec.ts`).
