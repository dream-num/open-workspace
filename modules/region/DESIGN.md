# Region: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built.

## Shape

`contracts/` (the models and capability definitions), `server/` (the catalog of regions, assignments, policies, the check, migrations), `client/` (the Admin pages).

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface DeploymentRegion { id: string; name: string; storage: string[]; processing: string[] }
interface ResidencyPolicy {
  store: string[];        // regions where data may be kept, backups, indexes and logs included
  process: string[];      // regions where it may be computed on, model calls included
  send: string[];         // outside destinations it may go to
}
interface IRegionPolicyService {
  check(context: ExecutionContext, action: "store" | "process" | "send", target: { region?: string; destination?: string; resources: ResourceRef[] }): void;   // throws a WorkspaceError
}
```

## How it works

- The deployment's policy and the organization's are intersected; neither widens the other.
- Where a provider stores or processes is declared by the provider's configuration, set by an operator.
- A deployment without regions configured has one, `WORKSPACE_REGION_ID` or `local-primary`, and every check passes inside it.

## Open

- Whether a deployment with several regions runs one API process per region or one process that routes. Decided when a customer needs more than one
