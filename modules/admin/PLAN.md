# Admin: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W6.1: The API

Needs: W6 of `platform/server-core`.

1. Read and write settings by scope, with preview of a change and history. Done for the organization's settings: `admin.setting.list`, `.preview`, `.change`, `.history`
2. The first-start command. Done: `pnpm admin:first`

Proves: AT-41, AT-42, AT-45, AT-46, AT-49, in `apps/api/src/server.test.ts` and `platform/server-core/src/config/config.test.ts`.

## W6.2: The interface

Needs: W6.1.

1. Forms from schemas; a module's contribution appears by registration. Done: the console in `client/`, tested by `tests/admin.spec.ts`
2. The members and groups pages of `modules/organization`. Waits for W4
3. Compact navigation and full-page contributed tasks (#462). Implemented in the Admin shell. `tests/admin.spec.ts` covers the drawer, focus and available page width at 390×844. `tests/agent-connectors.spec.ts` covers the shell’s back link from both audience entry points at phone and desktop widths.

Proves: AT-39, AT-40.

## W13: Files

Needs: W5, W6.

1. The files page that `modules/drive` contributes: find, settings in effect, change and lock, remove access, hand over

Proves: A scenario of its own.

## W16 delegated settings

Directory › Groups uses `organization.group.admin.groups` to limit delegated administrators to their own groups. Select a group to read its rules, preview a change or save against its current version. The same operations run over HTTP and, where the organization has opened administration to apps, MCP. The group change, version history and event commit together.

## U4: Brand

Needs: U1, W6. With `interfaces` and `platform/server-core`.

1. The capabilities over the brand's settings: the brand as everyone's page reads it, its parts with their versions, a change of several together, a color measured, an image checked, kept and served. Done: `server/brand.ts`
2. Account › Brand, with the page wearing the draft as its preview and a color that cannot be read kept from being saved. Done: `client/brand.tsx`, registered by `client/brand-page.ts`

Proves: the brand example of EXT-10, in `apps/api/src/brand.test.ts` (HTTP and MCP, SQLite and PostgreSQL), `modules/admin/server/brand.test.ts` and `tests/brand.spec.ts`.

## X5 developer tools

Security › Developer tools uses the installed capability and event definitions. On deployments with accounts, administrators select an app to see its active grants in their organization, including the person, scopes, grant date and last use. Revoking a selected grant uses K1’s token revocation and publishes an event in the same transaction. X1 supplies subscription controls and delivery history.

The SQLite and PostgreSQL checks cover the public event catalog, organization-specific availability, paged grant discovery, delegated administration and a token refusing calls after revocation. The browser scenario signs in two people and follows the grant from consent to revocation.

## G9: Data regions and operations

Needs: G9 of `modules/region`.

1. Account › Data regions, on the region module's capabilities: the organization's region and policy, the regions, a move. Done: `client/regions.tsx`. The policy's three lines are the region module's settings, drawn by the console under the page like any module's
2. Reporting › Operations for the deployment's administrators: the checks, the runtime, the languages with what the page's catalogs lack, the providers. Done: `client/operations.tsx`

Proves: GAT-31 and GAT-32 as a person sees them, in `tests/regions.spec.ts`.

## R8: Calls

Needs: R8 of `modules/rtc`.

1. Apps › Calls on `rtc.deployment.check`, which answers the provider with the checks, taking the place of the generic settings page of the RTC module, which has no client side. Done: `client/calls.tsx`, registered in `client/pages.ts`

Proves: what a person sees of RAT-02 and RTC-050, in `tests/calls-platform.spec.ts`.

## N2: Cluster

Account › Cluster for the deployment's administrators, on the host's capabilities `workspace.cluster.get`, `.token.create`, `.token.list`, `.token.revoke` and `.node.remove` (platform/server-core, N2). Roles that share the stores are shown disabled with the reason where the cluster keeps them on one machine. Proves: `tests/cluster.spec.ts`.

## BP18, step E: Organization data export

1. Contracts and ports in `platform/core/src/data-export.ts` and `platform/server-core/src/data-export.ts`: `DATA_EXPORTERS`, `DATA_EXPORT_REPOSITORY`, sensitive-field guard and zero-dependency ZIP archive writer/reader.
2. Migration 346 (`data_exports`) with SQLite and PostgreSQL adapters (`platform/database/src/data-export.test.ts` and `move.test.ts`).
3. Worker queue (`exports`), `admin.export.{sources,create,list,get,cancel,delete}`, authenticated download route `/workspace-api/admin/exports/:id/archive` with audit and expiry, and per-app exporters in Drive, Chat, Organization, Calendar, Contacts and Admin.
4. Admin › Security › Data export (`client/data-export.tsx`) with EN and zh-CN catalogs.

Proves: ADP-050 and ADT-09 in `apps/api/src/data-export.test.ts` (HTTP and MCP, SQLite and PostgreSQL) and `tests/data-export.spec.ts`.

## BP37: Audit families and Takeout parity

1. Shared family contracts, redaction helpers, and personal Takeout contracts in `platform/core/src/audit-families.ts` and `platform/core/src/data-export.ts`, plus structured `AuditFilter` / `AuditOperation` in `platform/server-core/src/audit.ts` and migration `560` (`data_exports.scope` and `audit_log_workspace_cap`).
2. Structured instrumentation across Mail, Organization (BP25 groups, BP51C department auto-groups, BP51 profiles/departments/CSV), Identity (SCIM), Knowledge (search & notebooks with query redaction), Automation (flow execution), Retention, Security alerts, and Takeout (organization & personal self-service, Mail exporter, expiry/download/failure lifecycle).
3. Admin › Reporting › Audit and investigation family tabs, per-family filter controls, structured Inspect dialog, OWASP-safe CSV/JSON export, and Data export Takeout audit link with EN and zh-CN catalogs.

Proves: AUD-BP-001 to AUD-BP-006 and AUD-BP-AT-01 to AUD-BP-AT-06 in `apps/api/src/audit-families-bp37.test.ts` (HTTP and MCP, SQLite and PostgreSQL) and `tests/audit-families-bp37.spec.ts` (Chrome 1440×900 and 390×844).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
