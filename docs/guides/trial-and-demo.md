# Four-Week Team Trial & End-to-End Decision Demo

This guide explains how to run a four-week team trial of Open Workspace — covering both an AI-model-configured organization and a model-free organization (`RD.3`, `P.3`) — how workspace **Feature Suites** defaults work, and how to run the automated six-stage decision trace demonstration on SQLite or PostgreSQL (`RD.5`, `RDY-BP-005`).

## 1. Two Supported Trial Topologies (`RD.3`)

Open Workspace treats an AI model as strongly recommended and never required ([decision 0084](../decisions/0084-phase-1-boundary.md)). A four-week team trial runs cleanly in either mode:

| Mode | What to configure | What works out of the box |
| --- | --- | --- |
| **Model-free organization** | Zero model connections (`modelsConfigured: false`). | Drive, all seven Univer Office editors, Chat, Mail, Calendar, Tasks, Contacts, Meet, Approvals, Forms, Flows, **Decisions Core** (options, anchored evidence, deadlines, rationale, precedents, 1-line execution status, post-decision reviews), **OCEL 2.0 JSON & SQLite exports**, **Help Centre** (`#/help`), and **Send feedback** with editable screenshots. AI-only menus and suites stay automatically hidden. |
| **Model-configured organization** | Connect at least one provider in `Admin › Apps › AI models` (or an internal OpenAI-compatible server). | Everything above, plus **Everyday AI Assistant** (Copilot, personal Secretary, Meeting Minutes, 1-page Decision Briefs, Rationale Drafts) with visible AI disclosure marks and quiet feedback. |

## 2. Feature Suites Defaults (`Admin › Account › Feature suites`)

New workspaces start calm and progressive with three default suites active (plus `Everyday AI Assistant` automatically revealed once a model is connected):

- **On by default**:
  - `workspace.core` (locked ON): Drive, Office, Chat, Mail, Calendar, Tasks, Contacts, Meet, Help Centre, and Send feedback.
  - `automation.flows`: Approvals, Forms, Flows, External Connections, Cross-System Traces, and OCEL 2.0 / XES / BPMN 2.0 standards.
  - `decisions.core`: **Decision Goals** & shared **Decision Identity** (configurable `everyone` vs `scoped` initiation in `Admin › Apps › Decisions › Decision rights`), working decisions, options, anchored evidence, `"Use as evidence"` menus, read-only historical Univer version snapshots (`office.version.snapshot`), Univer Edit History agent attribution, asynchronous **Decision Advisor**, post-decision review watches, and one-click or secretary-prompt **Briefing Site / Smart Doc / Doc / Slides** reports with clickable `[E#]` evidence chains.
  - `ai.assistant` (auto-hidden when no AI model is configured): Copilot, Secretary, Meeting Minutes, dual-gated reminder/ringer attending agent, Decision Brief, Rationale Draft, and model-synthesized Goal Reports.
- **Off by default (enable progressively during weeks 2–4)**:
  - `decisions.governance` (requires `decisions.core`): Decision rights matrix, bounded autonomous agent decisions, 11-type catalog, S.1 decision reporting, legal holds, one-action stances, PROV-O lineage, and bitemporal `"As known at"` outcome editor.
  - `policies`: Approved locked Policies in Force with effective dates, `"My policies"`, and decision policy pinning.
  - `ai.operations` (requires AI model): LLMOps releases, sandboxes, learning dashboard, and BP54 TRL JSONL / Croissant decision-trace dataset exports.
  - `ai.extraction` (requires `decisions.core` + AI model): Forward-only inferred evidence extraction across Office, Chat, Mail, Transcripts, and Minutes.

## 3. Four-Week Trial Cadence

1. **Week 1 — Everyday workspace & first decisions**: Invite the trial team, keep default Feature Suites, review the in-product **Help Centre** (`#/help`) and **First sign-in / First set-up checklists**, and encourage members to use **Account Menu › Send feedback** (anonymous by default with canvas redaction and a `"What will be sent"` privacy summary).
2. **Week 2 — Evidence, precedents, and outside connections**: Attach evidence from Chat, Drive, Mail, and Minutes onto active decisions; connect one external system (such as a CRM or issue tracker) through Flows with W3C `traceparent` correlation.
3. **Week 3 — Progressive governance & policies**: Turn on `policies` or `decisions.governance` in `Admin › Account › Feature suites` for teams that need locked policies or decision-rights matrices; review filed issues in `Admin › Reporting › Product feedback`.
4. **Week 4 — Post-decision reviews & standards export**: Complete 30-day reviews, export an OCEL 2.0 trace (model-free) or a BP54 TRL JSONL + Croissant dataset (with `ai.operations`), and review team feedback.

## 4. Running the End-to-End Decision Trace Demo (`RD.5`)

The six-stage demonstration (**Notice → Prepare → Discuss & Decide → Carry Out → Review → Learn & Reuse**) runs from a fresh database with **zero external accounts** using an in-process stand-in CRM server on `127.0.0.1`.

### Dual-DB Integration Runner (SQLite + PostgreSQL)

```bash
# Runs all 6 stages plus the dedicated Model-Free Organization verification on SQLite & PostgreSQL
WORKSPACE_TEST_DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/postgres" \
  node --experimental-strip-types --test apps/api/src/decision-demo-bp82.test.ts
```

### Real Chrome End-to-End Decision Demo

```bash
# Build the production client first
pnpm build

# Run the 6-stage decision demo in Chrome (uses SQLite by default, or PostgreSQL if WORKSPACE_TEST_DATABASE_URL is set)
npx playwright test tests/decision-demo.spec.ts

# Run the Send feedback (EN + zh-CN) & Help Centre browser verification
npx playwright test tests/feedback-help-bp82.spec.ts
```

### Optional Feedback Webhook Forwarding

Product feedback issues are always stored locally in `product_feedback_issues` with zero external accounts required. Operators who also want submissions mirrored to an external tracker can set:

- `WORKSPACE_FEEDBACK_ISSUE_URL`: HTTP/HTTPS webhook endpoint receiving the sanitized, PII-free feedback JSON payload.
- `WORKSPACE_FEEDBACK_ISSUE_TOKEN`: Optional Bearer token sent in the `Authorization` header (never logged or returned to clients).
