# 0083 Open Workspace's positioning: a system of record for decisions

Date: 2026-12-08. Status: accepted (BP71, Plan 2026-12-08 Part 0). Extends [decision 0031](0031-knowledge.md), [decision 0054](0054-ai-features-are-turned-on.md), [decision 0076](0076-roles-approvals-forms-learning-data.md), [decision 0080](0080-outside-services-through-connectors.md), and [decision 0081](0081-bitemporal-knowledge-access.md).

## Context

By `ef5468da` (2026-12-08), Open Workspace provides a complete self-hostable Business Plus workspace — Drive, seven Univer Office editors, Mail, Calendar, Tasks, Contacts, Chat, Meet with recording/transcription/minutes, Sites, Forms, Approvals, Flows, bitemporal Knowledge, Copilot, Workspace Agent, and Admin (`BP0`–`BP70`).

As organizations adopt AI agents alongside everyday collaboration, traditional enterprise systems of record (ERP, CRM, HRIS) record *what* transaction landed in a ledger, but lose *why* it happened: which options were weighed, what facts were known at that moment, which policy or exception applied, who was consulted, and what outcome followed weeks later. Without a clear product positioning, future work risks fragmenting across competing goals (trying to become a general automation hub, an open web agent, or an integration wrapper over third-party suites).

The owner confirmed Open Workspace's positioning on 2026-12-08.

## Decision

1. **Positioning statement (Part 0.1).**
   - **Open Workspace is a self-hostable system of record for decisions, built on a complete workspace.**
   - **One place, one set of rights.** People and their agents prepare, discuss, decide, carry out, and review their work in one workspace under one authorization service.
   - **The organization keeps the context of every decision:**
     - what was known, and when;
     - who discussed it, and what was said;
     - which options there were;
     - who decided, and why;
     - what was done;
     - what came of it.
   - **The same context serves AI.** It is the organization's AI context platform, serving its own secretary and agents as well as outside agents operating over MCP and the CLI under each person's rights.
   - Three layers of one product:
     - **The workspace is the means.** Documents, sheets, chat, meetings, mail, calendar, tasks, approvals, forms, and flows are where work and discussion happen.
     - **Decisions are the value.** Everyday work ends in decisions — an expense approved, a discount granted, a supplier chosen, final document wording, a customer followed up first — recorded with their full context where no ERP or CRM captures it.
     - **AI context is what it gives AI.** Agents act reliably only when grounded in the organization's entities, rules, policies, precedents, and past rationale.

2. **Public concepts and grounding (Part 0.2).**
   - Follows the concepts of **context graphs and decision traces** (Foundation Capital, 2025-12-22), **AI context platforms** (Gartner, 2026-11), and everyday **decision intelligence**.
   - Directly answers the core industry critique (Forrester): *fidelity is the hard part, not storage*, and decision traces float unless grounded in an entity foundation.
     - **Fidelity:** capture decisions where discussion actually happens, at the moment it happens, across every function.
     - **Entity grounding:** build on the workspace's existing ontology, bitemporal knowledge graph ([decision 0081](0081-bitemporal-knowledge-access.md)), and single authorization service ([decision 0076](0076-roles-approvals-forms-learning-data.md)).

3. **Architectural boundaries that follow (Part 0.3).**
   - **Division of operational roles:** Flows decide how work moves; LLMOps judges whether AI did it right; AIOps keeps paths healthy. None of them owns a business transaction in an outside system of record.
   - **What Open Workspace is not:**
     - not a second ERP or CRM (keeps references to business records, never copies their authoritative state);
     - not a general open agent (outside agents connect over MCP and the CLI; see [decision 0080](0080-outside-services-through-connectors.md));
     - not an integration platform or data warehouse;
     - not a race on communication infrastructure.
   - **Complete workspace first:** the workspace is offered whole so discussions happen where decisions and context are captured cleanly. Outside tools join only at cheap, standard coexistence edges (identity, mail, calendar, chat platforms as secretary entries, and outside agents/connectors).
   - **A model is strongly recommended, never required.** Decision context accumulates through three paths (Z.14): structured sources and manual entry with zero model configured, the workspace's own configured model, and people's own outside agents writing back over MCP. Without a model, the system of record for decisions stays whole (thinner, never absent).
   - **People decide; agents decide only within delegation, and are reviewed by default** ([decision 0086](0086-agents-decide-within-delegation.md)).

## Alternatives

- **An integration layer over Google Workspace, Microsoft 365, and Slack (refused).** Capturing high-fidelity decision traces across external suites fails in practice: third-party platforms restrict history reads for external AI (Slack Marketplace caps, metered Microsoft Teams export APIs, 30-day Meet transcript retention), scatter access-control models across incompatible directories, and lose live discussion context before a decision is taken. Coexistence belongs at standard edges (mail, calendar, identity, chat bridges), not deep third-party scraping.
- **A general open agent platform (refused).** Building an open web-browsing, code-executing, arbitrary-tool agent platform duplicates general-purpose frontier agents, expands security risk ([decision 0080](0080-outside-services-through-connectors.md)), and abandons Open Workspace's unique moat: verified organizational context, rights, policies, and precedents. Outside agents already reach Open Workspace through MCP, A2A, and the CLI.
- **A pure office and collaboration suite (refused).** Competing solely on document editing, email, and video calls leaves the organization's most valuable asset — the reasoning, options, policies, exceptions, and outcomes behind everyday choices — unstructured and invisible to both future teammates and AI agents.

## Consequences

- `docs/architecture.md`, `docs/README.md`, `README.md`, and `docs/glossary.md` adopt this positioning statement and vocabulary.
- Phase 1 scope and future feature prioritization are governed by [decision 0084](0084-phase-1-boundary.md): every new feature names the stage of a decision it serves (`notice`, `prepare`, `discuss`, `decide`, `carry out`, `review`).
- A new `modules/decisions` module (`BP73`–`BP76`, `BP83`–`BP84`, `BP89`–`BP92`) ties existing approvals, pending changes, minutes, chat, document comments, flows, bitemporal knowledge, and cross-system traces into first-class decisions.
