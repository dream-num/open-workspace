# Region: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## G9.1: Regions and policies

Needs: G1, W4, W6.

1. The models, the deployment's region from `WORKSPACE_REGION_ID`, an organization's assignment. Done: `server/repository.ts`, step 168 of the schema, `region.region.*`, `region.assignment.get`
2. Policies on the configuration service, intersected between deployment and organization. Done: three narrowing settings, `region.policy.changed`
3. The Admin pages for deployment and organization administrators. Done: Account › Data regions (`modules/admin/client/regions.tsx`), tested by `tests/regions.spec.ts`

Proves: GAT-01 for the region, in `apps/api/src/regions.test.ts`.

## G9.2: Checks

Needs: G9.1, W7.

1. The check in the pipeline and in the worker before protected data is stored, processed or sent. Done: the check and the `REGION_POLICY` port; the region module asks it before a move, in the request and again in the task. The other modules and the pipeline ask it in their own packages ([DESIGN.md](DESIGN.md#who-asks-the-check))
2. Providers declare where they store and process. Done: `declareProviders`; the models module and the outside connections of flows declare theirs with A2 and their next package

Proves: GAT-30, in `server/index.test.ts` and, over HTTP and MCP on both databases, `apps/api/src/regions.test.ts`.

## G9.3: Moving and operating

Needs: G9.2.

1. Moving an organization: the check, a plan to review, the cut-over with a recovery point, the old copies. Done with a second region stood in (`server/fixture.ts`); the transport between two deployments comes with N9
2. The operations view: language packs loaded, missing messages, ICU, time zone database and font versions, providers' regions. Done: `region.operations.get` and Reporting › Operations. Fonts are reported as not managed, and the contexts tasks use are not shown yet

Proves: GAT-31, GAT-32, in the same two test files.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## BP38 — Organization-wide at-rest data region coverage & department overrides (ORG-BP-003)

- [x] At-rest provider declarations across all 10 Phase 1 services (Drive, Office, Mail, Calendar, Chat, Meet, Groups/Directory, Audit/Exports, AI/Copilot, Sites) and capability pipeline residency gate.
- [x] Department/OU-level data region assignments with ancestor inheritance (`region_department_assignments`, migration 576; `region.department.{list,set,clear}`, `region.department.changed`), organization-wide compliance report (`region.compliance.report`), and Admin › Account › Data regions compliance, department, and policy tester UI (`ORG-BP-AT-03`).
