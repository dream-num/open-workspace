# 0086 Agents deciding within delegation, reviewed by default

Date: 2026-12-08. Status: accepted (BP71, Plan 2026-12-08 Part Z.3a). Extends [decision 0069](0069-agent-delegation-and-confirmations.md) and [decision 0077](0077-learning-data-never-evaluates-individuals.md).

## Context

In Open Workspace, people decide and agents prepare, gather materials, draft briefs, recommend options, and carry out confirmed actions. However, for high-volume, bounded operational decision types (such as small routine expense exceptions or standard pre-approved discounts), organizations want a person or role holder to be able to delegate decision execution to their agent within explicit limits — without weakening human accountability, creating shadow authority outside AX1 delegation ([decision 0069](0069-agent-delegation-and-confirmations.md)), or allowing external untrusted content to trigger autonomous decisions.

The owner confirmed on 2026-12-08 that agents may decide in Phase 1 only within explicit delegation and reviewed by a person by default (`Z.3a`).

## Decision

1. **Three-mode per-decision-type setting (`agentDecision`).** Every decision type in `modules/decisions` carries an `agentDecision` setting:
   - **`not allowed` (default for every decision type):** agents prepare materials, draft briefs, and recommend only; calling `decisions.decide` as an agent is refused.
   - **`with review` (the only mode an organization or department administrator turns on by default):** when a person's AX1 delegation (`identity.delegation.*`) or an organization role's delegation allows that decision type within its limits, the person's agent may submit a decision.
     - That decision does **not** take effect immediately: it creates a `BP60` pending change for the delegating person (or role holder) to confirm in one click alongside the decision brief and server-computed facts.
     - Confirming marks the decision `decided` and records the person as the reviewer.
     - Declining returns the decision to `ready` without taking effect.
     - An agent can never confirm its own pending change (`AGP-052`).
   - **`without review` (explicit opt-in by privileged administrators only):** administrators holding the decision-rights privilege may allow unreviewed agent decisions for a specific decision type strictly within explicit bounds (such as a monetary amount or field threshold and a daily cap). Every such decision:
     - is explicitly marked `"decided by an agent without review"` together with the delegation that authorized it;
     - is written to the audit log;
     - is listed for the delegating person, who may reopen it within the decision type's review period.

2. **Extending AX1 delegation, never bypassing it.**
   - Agent decisions use AX1 grants ([decision 0069](0069-agent-delegation-and-confirmations.md)) bound to decision types, scopes, and numeric/field limits, checked through the single authorization service ([decision 0076](0076-roles-approvals-forms-learning-data.md)) on every call over HTTP, MCP, CLI, and Flows.
   - A claim exceeding the delegation's limit (for example, a 700 claim under a 500 delegation) is refused as a decision and may only be recorded as a recommendation.

3. **Full provenance recording.**
   - Every decision taken by an agent records: the agent identity, the delegation grant ID, the effective rights that authorized it, the decision brief it relied on, and the human review record (when reviewed) or the `"without review"` marker and bounds.

4. **Strict exclusions.**
   - **Outside agents** connected over MCP, A2A, or CLI obey the exact same `agentDecision` setting under the delegating person's grant.
   - **Outside content never leads an agent to decide (Part N.5 containment).** An email, external chat message, or webhook payload from outside the organization cannot trigger an agent decision (reviewed or unreviewed); it may at most prepare draft materials or surface a recommendation for a human decider.

5. **Aggregate-only measurement.**
   - Decision value measures (`Z.11`) track the share of decisions taken by agents with review and without review, and how often reviewers modified or declined agent decisions, strictly as aggregates by decision type and department under `S.1` minimum group size and [decision 0077](0077-learning-data-never-evaluates-individuals.md) — never per person.

## Alternatives

- **Forbid agents from deciding entirely in Phase 1 (refused).** Forces people to re-enter bounded routine decisions by hand even when an explicit AX1 delegation exists, and prevents collecting structured human-review preference signals on agent decisions.
- **Allow unreviewed autonomous agent decisions whenever an agent has a general write scope (refused).** Breaks human accountability, invites silent policy breaches, and creates severe prompt-injection blast radius from external content.
- **Build a separate agent-decision approval queue outside `BP60` pending changes (refused).** Fragments the user's review workflow and bypasses Part N's server-computed facts, detail-review gates, and N.6 learning labels.

## Consequences

- `BP74` implements `agentDecision` on decision types, AX1 delegation limit checks on `decisions.decide`, `BP60` pending-change routing for `with review`, capped audited execution with reopen listing for `without review`, and Part N.5 outside-content blocking.
- `BP76` exposes aggregate agent-decision metrics in Admin › Reporting › Decisions under `S.1` suppression.
