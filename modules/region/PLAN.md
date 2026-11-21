# Region: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## G9.1: Regions and policies

Needs: G1, W4, W6.

1. The models, the deployment's region from `WORKSPACE_REGION_ID`, an organization's assignment
2. Policies on the configuration service, intersected between deployment and organization
3. The Admin pages for deployment and organization administrators

Proves: GAT-01 for the region.

## G9.2: Checks

Needs: G9.1, W7.

1. The check in the pipeline and in the worker before protected data is stored, processed or sent
2. Providers declare where they store and process

Proves: GAT-30.

## G9.3: Moving and operating

Needs: G9.2.

1. Moving an organization: the check, a plan to review, the cut-over with a recovery point, the old copies
2. The operations view: language packs loaded, missing messages, ICU, time zone database and font versions, providers' regions

Proves: GAT-31, GAT-32.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
