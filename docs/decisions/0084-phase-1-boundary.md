# 0084 Phase 1: a complete workspace and its decision layer

Date: 2026-12-08. Status: accepted (BP71, Plan 2026-12-08 Parts ST.2, ST.3, PB, and Z.17 E.16). Extends [decision 0065](0065-the-second-phase-has-one-list.md), [decision 0073](0073-business-plus-scope.md), [decision 0080](0080-outside-services-through-connectors.md), and [decision 0083](0083-positioning-system-of-record-for-decisions.md).

## Context

On `ef5468da` (2026-12-08), 193 of 231 roadmap packages are complete, including Business Plus parity (`BP20`–`BP70`) and the onboarding redesign (`#1215`), leaving 38 earlier open packages alongside the new decision layer (Part Z, including Z.17), cross-system tracing and process standards (Part Y), calendar coexistence (Part CL), and release readiness (Part RD).

The owner defined Phase 1 on 2026-12-05 as the point where a company of up to 300 people can install Open Workspace on one machine and use it every day (clusters belong to Phase 2), and extended Phase 1 on 2026-12-08 to include the decision layer. Without a hard boundary, remaining multi-node, secondary-interface, and non-core infrastructure work would delay shipping a coherent Phase 1 release.

## Decision

### 1. In Phase 1 (Part PB.1)

- Everything merged through `BP70` and the onboarding redesign (`ef5468da`).
- Remaining earlier packages classified below as **Finish** or **Parity only**.
- New packages `BP71`–`BP92`:
  - **Part Z (including Z.17):** first-class decisions, decision sources, three accumulation paths, decision rights, agents deciding within delegation, briefs, rationale, precedents, reviews, context completeness, value measures, time in decisions, policies in force, unified `PassageAnchor` evidence, option versions, lineage, outcome ladder, stances in one action, and live evidence extraction (`BP71`, `BP73`–`BP76`, `BP83`–`BP92`).
  - **Part Y:** cross-system tracing, stages and failure classes, graded outcomes, external record references, declared drivers, connection health/breakers/stewards, outside-agent telemetry, process standards (`OCEL 2.0`, `XES`, `BPMN 2.0`, `CloudEvents`), business outcomes as labels, and process context for the secretary (`BP77`–`BP80`).
  - **Part CL:** calendar provider coexistence for Google Calendar, Microsoft 365, and CalDAV (`BP81`).
  - **Part RD:** Apache-2.0 license, security process and signed SBOM releases, four-week self-hosting trial, feedback entry, help centre, and end-to-end decision demonstration (`BP72`, `BP82`).

### 2. Treatment of the 38 remaining earlier packages (Part ST.2)

- **Finish** (complete to roadmap row acceptance): `EN3`, `G3` (`G3.2`), `G10` (last, with exit criteria), `BP0`, `N0`, `KG3`, `KG4`, `WA3` (verify and close out), `BR4`, `BR5`.
- **Parity only** (complete only what the Google Workspace Business Plus parity matrix requires; nothing beyond): `MW2`, `E1`–`E6`, `E8`, `R3`, `R4`, `R6`–`R10`, and `R11` (parity only if a parity row needs it; otherwise Phase 2).
- **Close as moved:** `AP12` (moved to `BR4`).
- **Owner confirmation (`needs-owner`):** `BR9` — keep the five qualified chat platform families and stop there.
- **Deferred to Phase 2** (stop work, leave existing branches and roadmap rows as they stand, add `phase-2` label): `E7` (end-to-end encrypted mail), `CA8` (managing agent on outside platforms), `BP1` (native installers — `BP41`'s HTTPS stays in Phase 1), `U3` (Microsoft 365 interface pack), `N2` (cluster roster and joining), `N5` (roles as processes), `N6` (cluster database), `N7` (cluster operations — single-machine monitoring is done in `BP48`), `N8` (Kubernetes), and `N9` (cells).

### 3. Frozen at parity in Phase 1 (Part PB.2)

Bugs and parity gaps are fixed, but these areas are not deepened in Phase 1:

- **Communication infrastructure:** audio/video engines, mail server internals, and recording. Investment in Meet, Chat, and Mail goes toward turning discussion into decisions (`Z.2`, `Z.17`).
- **Chat platform connectors:** the eight existing platforms (`Slack`, `Feishu/Lark`, `DingTalk`, `WeCom`, `Discord`, `Microsoft Teams`, `Google Chat`, incoming webhooks). No new chat platform in Phase 1.
- **Data synchronization and transformation (`BP52`):** no new transformation or data-warehouse features. External data enters as decision material and results write back (`Y.4`).
- **LLMOps statistics:** sandbox replay and department rollout remain the defaults; no new statistical experimentation machinery.
- **Media editors:** `modules/media` remains untouched in Phase 1. Amended by [decision 0092](0092-image-editor-in-phase-1.md): the image editor is built in Phase 1; the video editor stays frozen.

### 4. Explicitly out of Phase 1 (Part PB.3 and Z.17 E.16)

- Deep ingestion of outside communication tools (outside meeting transcripts, outside chat histories, outside file permissions; Part `CL.2`). Context completeness (`Z.8`) states these gaps honestly; organizations may still connect external sources via MCP connectors (`V`).
- A built-in browser, crawler, virtual machine, or search engine ([decision 0080](0080-outside-services-through-connectors.md)).
- Model training inside the workspace; training stays outside via `BP54` exports ([decision 0016](0016-heavy-work-optional-and-queued.md)).
- Training with decision outcomes as rewards (`Z.9`), because outcomes are only observed for the chosen option.
- New exchange or semantic standards without a named consumer (`Y.8`).
- Retroactive evidence extraction over historical content created before extraction is enabled (`Z.17` `E.16`).
- A separate project-management module ([decision 0088](0088-time-in-decisions.md)) or a separate policy module ([decision 0087](0087-policies-in-force.md)).

### 5. Standing disciplines (Part PB.4)

From 2026-12-08 onward, three review gates apply to every pull request:

1. **Every new setting** explains why its published default is not enough.
2. **Every new standard** requires a decision record naming who will consume it (`docs/standards.md`).
3. **Every new feature** names the stage of a decision it serves: `notice`, `prepare`, `discuss`, `decide`, `carry out`, or `review`. A feature that serves none waits for Phase 2.

### 6. Phase 1 exit criteria (Part PB.5)

Phase 1 ends only when every criterion holds:

1. A company of up to 300 people can install Open Workspace on one machine and use it every day (`ST.3`).
2. `pnpm verify` passes on `main`, and CI is green on both SQLite and PostgreSQL.
3. `G10` release acceptance passes, with every parity row in [docs/parity/business-plus.md](../parity/business-plus.md) `done` or approved `out of scope` (except rows the owner marked "later").
4. The team has used the workspace for its own daily work for **four consecutive weeks** on a trial installation with a model configured (plus a second model-free trial organization keeping structured, manual, and outside-agent paths honest), including decisions, approvals, meetings with minutes, the secretary, and flows, with findings fixed or listed (`RD.3`).
5. Decision lead time and the other value measures of `Z.11` are measured on that four-week use.
6. High findings from the security review (`S.3`) are closed, and the `RD.2` security process (`SECURITY.md`, CRA runbook, SBOM, signed releases) is in place.
7. The license decision (`RD.1`, [decision 0085](0085-apache-2-license.md)) is landed.
8. The end-to-end decision demonstration (`RD.5`, `tests/decision-demo.spec.ts`) passes on a fresh install on both SQLite and PostgreSQL.

## Alternatives

- **Finish multi-node clustering (`N2`, `N5`–`N9`), native installers (`BP1`), and the Microsoft 365 pack (`U3`) before shipping Phase 1 (refused).** Delays validating the core 300-seat single-machine workspace and decision layer with real daily team usage and risks spending months on multi-node infrastructure before v1.0 feedback.
- **Ship the workspace without the decision layer (`BP70` as Phase 1 exit) (refused).** Delivers an office suite copy without the differentiating system-of-record-for-decisions value proposition ([decision 0083](0083-positioning-system-of-record-for-decisions.md)).

## Consequences

- `docs/roadmap.md` records `"phase 2 by decision 0084"` and `"parity only by decision 0084"` on the corresponding open rows, closes `AP12` as moved to `BR4`, and registers `BP71`–`BP92`.
- `.github/labels.yml` adds `phase-2`, `trial`, `area:decisions`, `agent:4`, and `agent:5`.
- `AGENTS.md` enforces the decision-stage discipline for every new feature.
