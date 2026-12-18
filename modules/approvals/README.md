# Approvals

Unified Approvals hub, versioned approval templates, conditional and Delegation of Authority (DoA) approval chains, away delegation, Chat card and phone-link decisions, read-only smart-table reporting sync, and strict record-level read visibility.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | BP55 Step 2 |
| Requirements | Part B (B.2, B.3, B.3a, B.4), C.4, C.5, Part F |
| Depends on | `platform/core`, `platform/server-core`, `platform/client-core`, `platform/intl` |
| Today | Built (`server/`, `client/`, `skills/admin-approvals/`, migrations `635`–`639`). |

The `organization_head` step resolves active business heads from the directory at routing time. The requester cannot approve their own submission. When no eligible head remains, preview and submission report a blocking issue even if the template normally falls back to administrators. An explicit administrator target remains available for administrative approvals.

## Owns

- The full Approval Center at `#/approvals` and its Awaiting me view in Studio at `#/flows/approvals`. Studio shows pending decisions. Creation, history, delegation and template editing live in the center. Old Studio template links forward the selected starter.
- Approval templates and immutable template versions (`approvals_templates`, `approvals_template_versions`)
- Dedicated approval request records, chain steps, decisions, comments, and Chat card bindings (`approvals_requests`, `approvals_steps`, `approvals_comments`, `approvals_chat_cards`)
- Away delegation rules and explicit AX1 agent approval delegations (`approvals_away_delegates`, `approvals_agent_delegations`)
- Strict record-level read visibility registered with `modules/authorization`
- Approval Center gathering template approvals, Drive file approvals, Flow decisions, Drive access requests, and AP3/agent confirmations

## Offers to others

- `APPROVAL_CARD_ACTIONS` (`platform/server-core/src/approvals.ts`): hydrates live approval Chat cards and validates Approve/Decline card clicks
- Declared events: `approvals.request.created`, `approvals.request.assigned`, `approvals.request.decided`, `approvals.request.returned`, `approvals.request.withdrawn`, `approvals.request.completed`, `approvals.template.published`
- Declared admin privilege: `approvals.templates.manage` (`departmentScopable: true`)

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| BP55 Step 2 | Unified Approvals hub, versioned templates, DoA chains, 6 special cases, strict record visibility, Chat cards, phone links, Bases read-only sync, BP21/BP54 hooks, GM3 UI | done |
| BP73, BP76 | Approval requests registered as decision sources via `DECISION_SOURCE_PORT` (`BP73`) and approval templates synchronized as decision types (`BP76`) | planned |
