# 0087 Policies as versioned Drive documents in force

Date: 2026-12-08. Status: accepted (BP71, Plan 2026-12-08 Part Z.16). Extends [decision 0031](0031-knowledge.md), [decision 0076](0076-roles-approvals-forms-learning-data.md), [decision 0077](0077-learning-data-never-evaluates-individuals.md), and [decision 0081](0081-bitemporal-knowledge-access.md).

## Context

Everyday organizational decisions rely on written policies (travel limits, customer discount bands, security rules, purchasing thresholds). Open Workspace already provides Team Drives (`W15`), version-bound file approvals with automatic locking (`BP55`), classification labels with typed fields (`BP30`), Sites (`BP38`), bitemporal knowledge with query-time access (`BP68`), quick-start organization templates (`BP58`), and attention items (`BP62`).

What is missing is policy semantics: knowing which approved version of a document is in force on a given date, which departments/roles/decision types it applies to, letting every member see the policies that apply to them, recording mandatory compliance acknowledgements, and pinning the exact in-force policy version (and any granted exception) on every decision.

## Decision

1. **A policy is a labelled Drive document with in-force semantics — no separate `modules/policies` module.**
   - Drive continues to store policy files, versions, sharing, and locks. `modules/decisions` and `modules/knowledge` supply the policy semantics, applicability lookup, exception tracking, and bitemporal effective periods.
   - Quick start (`BP58`) creates a `"Policies"` Team Drive in every organization template (readable by every member, editable by policy owners). Departments may maintain their own policies Drives under the same rules.
   - A `BP30` classification label `"Policy"` defines typed fields: `owner`, `scope` (departments, groups, organization roles, decision types), `effectiveFrom`, `effectiveUntil`, `version`, `reviewCycle`, `acknowledgementRequired`, and `supersedes`, extensible by administrators.
   - **Version in force:** a policy version is in force for `[effectiveFrom, effectiveUntil]` only once approved and locked through `BP55` Drive file approvals. A newly approved version whose `effectiveFrom` is in the future does not take effect early; superseded versions remain readable as the version in force for their historical period.

2. **Core ontology addition (`Policy`).**
   - `platform/core` adds the `Policy` entity type and the relations `appliesTo` (to departments, groups, organization roles, and decision types) and `supersedes` in a small commit of its own (`BP84`).
   - Effective dates map directly to `BP68` valid time, so bitemporal queries ("which travel policy applied on 20 March vs. 20 April?") resolve deterministically under the caller's current access ([decision 0081](0081-bitemporal-knowledge-access.md)).

3. **Decisions, exceptions, and policy review proposals.**
   - Decision briefs list applicable policies in force with their version and effective date; decided decisions pin those versions (`Z.1`).
   - Departing from an applicable policy records an explicit exception on the decision with the approver named by decision rights (`Z.3`), the reason, and the exception's scope (`this case only`, `until a date`, or `standing`, `Z.17 E.5`).
   - Admin › Apps › Decisions › Policies tracks owner, scope, version in force, next review, and exception counts. Recurring one-off exceptions above a configurable threshold, or any decision with `standing` scope departing from a policy, propose a policy review to the policy owner (`Z.17 E.5`).

4. **Member visibility and Sites template.**
   - **"My policies"** (in Drive and the account menu) lists the in-force policies applying to the caller by department, group, and organization role, newest changes first, highlighting what changed since the version they last opened.
   - Publishing or changing an applicable policy sends a `P2` attention item, or a `P1` `"read and confirm"` to-do when acknowledgement is required.
   - An optional `"Policies"` Site template (`modules/sites`) renders an intranet directory of policies in force from the Drive, strictly filtered to what each visitor may read.
   - Capabilities `decisions.policy.{list,get,applicable,acknowledge}` and events `decisions.policy.{inForce,superseded,acknowledged}` are served across HTTP, MCP, CLI, and Flows, and work fully with no model configured (secretary Q&A and `admin-policies` label drafting require a model).

5. **Acknowledgement is strictly a compliance record, never an individual evaluation.**
   - Acknowledgements record who confirmed which policy version and when, governed by `BP21` retention and legal holds.
   - Policy owners see aggregate completion rates under `S.1` minimum group size.
   - Named acknowledgement records are visible **only** to holders of a dedicated `BP57` compliance privilege, with every read audited.
   - Extending [decision 0077](0077-learning-data-never-evaluates-individuals.md), acknowledgement records are never exposed to managers or HR for employee scoring, ranking, or individual performance evaluation.

## Alternatives

- **Build a dedicated `modules/policies` module with its own document editor and approval engine (refused).** Duplicates Drive storage, version history, Univer editing, `BP30` classification fields, `BP55` file approvals/locking, and `BP21` retention, creating a second document store and permission boundary.
- **Expose individual policy acknowledgement lists to every policy owner or line manager (refused).** Violates [decision 0077](0077-learning-data-never-evaluates-individuals.md) and turns a compliance record into an employee-monitoring surface.

## Consequences

- `BP84` adds `Policy`, `appliesTo`, and `supersedes` to `platform/core`, wires `BP30`/`BP55` Drive policy semantics, implements `decisions.policy.*`, `"My policies"`, compliance-gated acknowledgement, Admin › Apps › Decisions › Policies, `admin-policies` skill, and the optional Policies Site template.
- `BP75` and `BP84` connect `Z.17 E.5` exception scopes so one-off exceptions are never cited by the secretary as standing policy and recurring exceptions prompt policy owners to review.
