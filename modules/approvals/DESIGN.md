# Approvals: technical design

How `modules/approvals` is built. What it owns and where it stands is in [README.md](README.md); steps are in [PLAN.md](PLAN.md).

## Shape

Template list entries include `canEdit` for the current caller. The list and mutation check use the same department scope. A template's visibility and access to approval records are separate from editing its definition. The designer and Workbench use this flag to open an editable template by id and recheck the list on entry.

For reports, `approvals.request.list` accepts an inclusive `completedFrom` and exclusive `completedBefore` in epoch milliseconds. Using either bound orders requests by final resolution. In the sent view the repository filters by requester, state and completion interval before limiting the query. One extra visible request sets `hasMore` without including its data in the response.

- **Dedicated operational store (B.4).** Approvals are stored in dedicated `approvals_*` tables (migrations `635`–`639`), never in a smart table, because Univer Bases permissions restrict editing only and do not hide records from readers.
- **Strict record-level READ visibility.** An approval request and its discussion are readable ONLY by:
  1. the submitter (`requesterId`);
  2. chain approvers **strictly from the moment the request reaches their step** (upcoming Step 2+ approvers receive `403`/`404` before their step activates);
  3. `copyTo` recipients;
  4. template administrators;
  5. auditors via the audit log (never raw operational reads by ordinary employees).
  Registered as a `ResourceResolver` (`approvals.request`, `approvals.template`) with `modules/authorization`.
- **Unified Hub (B.2).** `approvals.hub.list` aggregates template requests, Drive file approvals (`DRIVE_APPROVALS_PORT`), Flow approval steps (`APPROVAL_FLOW_PORT`), and AP3 access/confirmation requests (`REQUESTS`).
- **Localized previews.** Preview keeps the blocking error list for existing callers and adds optional `fieldErrors` keyed by field ID. Request detail includes the template slug for displaying starter labels. Match known default labels by starter and stable ID at read time. Preserve stored versions, selected values, routing operands and authored overrides on both SQLite and PostgreSQL.
- **Chain engine & DoA (B.3, B.3a).** Evaluates server-computed form totals, nested condition branches with default branch, per-department overrides, all 4 stop rules (`levels`, `until_title_or_role`, `until_department_level`, `until_approval_limit` via `ORGANIZATION_ROLES`), and all 6 special cases (no self-approval, duplicate auto-pass, no-approver fallback, published SLA timeouts 24h/72h, away delegate with Calendar OOO + "on behalf of", and SoD conflict checks).
- **Secretary & AX1 guard (B.2).** `approvals.request.decide` is on the agent's never-list: any agent call is refused with `403` unless an explicit person-granted AX1 delegation exists for that specific template (within optional amount/expiry bounds). `approvals.request.summarize` and `approvals.request.remind` are available to the secretary.
- **Reporting sync, BP21, BP54 (B.4).** Optional sync to an admin-owned smart table via `BASE_REPORTING_PORT` locks synced records read-only via Univer Bases record permissions (`record.getPermission().setReadOnly()`). Honors BP21 retention/legal holds via `RETENTION_PORT` and emits de-identified trajectories to `LEARNING_CAPTURE` (BP54).
