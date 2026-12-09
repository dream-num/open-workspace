# Decisions

System of record for working decisions across the workspace: questions, versioned options, pinned materials, recommendations, rationale, linked actions, proposed decisions awaiting human confirmation, and unified integration with Approvals, Pending Changes, Meeting Minutes, Chat, Office comments, and Flows.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | `BP73` (decision object, sources & three accumulation paths), `BP74` (decision rights & delegated agent decisions), `BP75` (briefs, drafted rationale & precedents), `BP76` (types, review, context completeness, privacy, retention & value measures), `BP83` (time & execution plans), `BP84` (policies in force), `BP89`–`BP92` (evidence, non-voting stances & extraction) |
| Requirements | `DEC-BP-001` to `DEC-BP-009` ([requirements-business-plus.md](../../docs/requirements-business-plus.md)), [decision 0083](../../docs/decisions/0083-positioning-system-of-record-for-decisions.md), [decision 0084](../../docs/decisions/0084-phase-1-boundary.md), [decision 0086](../../docs/decisions/0086-agents-decide-within-delegation.md), [decision 0089](../../docs/decisions/0089-decision-evidence-anchors-provenance-stances.md) |
| Decision stages served | `notice`, `prepare`, `discuss`, `decide`, `carry out`, `review` |
| Depends on | `platform/core`, `platform/intl`, `platform/server-core`, `platform/client-core` |
| Today | `BP73` implemented: dual-DB schema (`migrations 705`–`707`), `server/` capabilities & events across HTTP/MCP/CLI/Flows, `DECISIONS_PORT` & `DECISION_SOURCE_PORT`, Knowledge Graph `Decision` / `decidedIn` projection, Part K `decisions.waiting` attention kind, Approvals/Pending Changes/Minutes/Flows/Copilot source integrations, GM3 `client/` Decisions app with no-model notice, and Chat `"Make this a decision"` entry. |

## Owns

- Working decision records (`decisions`), versioned options (`decision_options`, `decision_option_versions`), pinned materials (`decision_materials`), linked carrying-out actions (`decision_actions`), non-duplicating source links (`decision_source_links`), and human-confirmed decision proposals (`decision_proposals`).
- Decision lifecycle transitions (`open`, `preparing`, `ready`, `decided`, `carrying_out`, `done`, `reviewed`, `withdrawn`) and recorded reopenings.
- Recommendation adoption classification (`adopted`, `modified_then_adopted`, `not_adopted`) anchored to exact `(optionId, optionVersion)` pairs (`Z.17 E.2`).
- Three-path context accumulation (`structured`, `manual`, `outside_agent`, `model`) with unconditional model-free operation (`Z.13`, `Z.14`, `P.3`).
- The Decisions client application (`#/decisions`), proposed-decisions queue, and personal inbox view.

## Offers to others

- `DECISIONS_PORT` (`@open-workspace/server-core/decisions`): caller-authorized queries, precedent lookup, material attachment, action linking, and outcome step updates.
- `DECISION_SOURCE_PORT` (`@open-workspace/server-core/decisions`): zero-coupling registration and synchronization for Approvals, Pending Changes, Minutes, Chat, Office comments, Flows, AIOps, and AI releases without copying source domain records.
- `decisions.*` capabilities across HTTP, MCP, CLI, and Flows, plus declared events (`decisions.decision.*`, `decisions.action.linked`) and Knowledge Graph `Decision` / `decidedIn` projections.
- Attention kind `decisions.waiting` (`P1`, decision-actionable) integrated with Part K.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| BP73 | Decision object, versioned options, pinned materials, proposals, `DECISIONS_PORT` / `DECISION_SOURCE_PORT`, three accumulation paths, Decisions UI & Chat entry (`Z.1`, `Z.2`, `Z.12`–`Z.14`) | done |
| BP74 | Decision rights in `modules/authorization` and delegated `agentDecision` modes (`Z.3`, `Z.3a`) | planned |
| BP75 | Decision briefs, drafted rationale, and rights-filtered precedent search (`Z.4`–`Z.6`, `E.5`) | planned |
| BP76 | Decision types Admin, post-decision reviews, retention/holds, learning datasets & value measures (`Z.7`–`Z.11`) | planned |
| BP83 | Time fields, freshness, validity windows, execution plans & watched schedules (`Z.15`) | planned |
| BP84 | Policies in force, exceptions & compliance acknowledgements (`Z.16`) | planned |
| BP89–BP92 | Evidence items, PROV-O lineage, one-click non-voting stances & forward-only extraction (`Z.17`) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.
