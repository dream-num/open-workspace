# Region: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md).

## Shape

`server/` only: `index.ts` (the settings, the capabilities, the events, the module), `policy.ts` (the check), `moves.ts` (moving an organization), `operations.ts` (the operations view), `repository.ts` with `memory.ts` and the contract in `testing.ts`, `transport.ts` (the port to another region), `fixture.ts` (two modules for the tests). The SQL is in `platform/database/src/{schema,sqlite,postgres}/region.ts`. The port other modules ask is in `platform/server-core/src/region.ts`. The pages are Admin's (`modules/admin/client/regions.tsx`, `operations.tsx`): the module has no client side of its own, and its contracts stay in `server/` until a second package needs them.

## Contracts

```ts
// platform/server-core/src/region.ts
type ResidencyAction = "store" | "process" | "send";
interface ResidencyTarget { service: string; region?: string; destination?: string; resources?: ResourceRef[] }
interface RegionPolicyService {
  check(context, action, target): Promise<void>;                 // throws forbidden or unavailable, and records it
  decide(context, action, target): Promise<ResidencyDecision>;   // the same answer, recorded nowhere
  regionOf(workspace): Promise<string>;
  declareProviders(module, source): void;                        // where a module's providers keep and compute data
}

// modules/region/server/transport.ts
interface RegionTransport { inspect; copy; freeze; verify; discard; removeOldCopies }
```

The check is asynchronous, where the first sketch had it answer at once: it reads the assignment and the settings.

## Data

In the workspace database, in both of its forms (step 168).

- `region_regions`: the deployment's regions, without an organization: id, name, place, what it keeps and computes, a version
- `region_assignments`: one row per organization that a move brought somewhere. No row: the deployment's own region
- `region_migrations`: an organization's moves. The state and the two regions are columns; the plan, the findings and the trail are JSON text. An index allows one move that has not ended per organization

## How it works

**Regions.** The deployment is one region, `WORKSPACE_REGION_ID` or `local-primary`. It exists without being registered and can be registered to give it a name and a place. The others are registered by a deployment administrator. A region's id is lower-case letters, digits and hyphens, so that it is never a cloud vendor's string taken as it is, and never mistaken for a host name.

**The policy.** Three settings of the configuration service, each a list that narrows (`narrows: true`): the deployment sets one in its environment, an organization may only shorten it, and the value in effect is what both allow. An organization's own region is always allowed for storing and processing; the lists say what else is. For sending, the list holds regions and hosts (`api.example.com`, `*.example.com`). **A setting nobody set limits nothing.** That is what lets a deployment on one machine use an outside model without configuring anything, and what keeps existing deployments working when the other modules begin to ask.

**The check** (`policy.ts`), in this order:

1. An organization whose region is neither the deployment's nor registered: `unavailable`. An upgrade taken back leaves such rows; nothing is guessed.
2. An organization in a move's cut-over: `unavailable`, to be tried again. A move whose task is gone is ended first, so that nothing stays frozen behind it.
3. Sending: allowed where nothing limits it, where the target's region is the organization's own or in the list, or where its host matches the list. A target that names neither a region nor a host is refused under a limit.
4. Storing and processing: allowed in the organization's own region. Refused in this deployment when the organization lives elsewhere, whatever the policy says. Otherwise allowed where nothing limits it or the list names the region.
5. A check that cannot be made (a store that does not answer) is `unavailable`. It never answers yes because it failed.

`check` writes each refusal to the audit log under `region.residency.check`, with the service, the action, the organization's region and where the data would have gone. It writes outside the caller's transaction, so that the record stays when the caller's change is undone. The check's own reads take part in whatever transaction it is asked in (the repository joins, on both databases), so a module may ask while it changes something of its own.

**A move** (`moves.ts`). Planned by the organization's administrators: the policy is asked first and refuses outright; then the source, the target, the tasks in progress, the declared providers and the transport are looked at, and the plan is kept with what was found. Started by a deployment administrator at the version that was read. Carried out by a task of the `region` queue: the checks again, the copy in parts with its place kept in the task's checkpoint, the cut-over (the check then refuses everything for the organization), a last pass, the comparison, and the switch in one transaction: the assignment, the move's end, its events and the task that removes the old copies when their days are over (`region.oldCopiesDays`, 30 by default), which is the workspace's own and does not depend on whoever started the move still being a member. A failure before the cut-over that may pass is tried again from where the copy stood; one in the cut-over takes it back at once. Cancelling works until the cut-over.

**The operations view** (`operations.ts`) reports the runtime's versions, the interface languages with whether they have texts and formats, that no font set is managed, the declared providers against the caller's organization's policy, settings waiting for a restart, and a list of checks. Each check says whether it affects only what is shown (`display`: may be `degraded`) or whether work goes on (`business`: `ok` or `failed`, never degraded).

## Who asks the check

Nothing outside this module asks yet: each module does in its own package, by naming `REGION_POLICY` as optional and calling `check` at the moment of the operation, in the API and again in the worker.

| Module | Where | Asks |
| --- | --- | --- |
| `modules/models` (A2) | Before a call to a connection, with the connection's `region` and address | `process`, and `send` with the host |
| `modules/automation` | `server/connections.ts`, before a step calls an outside connection, with `data.region` | `send` |
| `modules/knowledge` | Before passages are embedded or indexed outside the database | `process`, `store` |
| `modules/recording`, `modules/transcription` | Where `ArtifactJobAuthority.regionAllows` is answered today | `store`, `process` |
| `connectors/storage` | When an object store in another region is configured | `store` |
| Backups and exports (EN3, `modules/office`) | Before a copy leaves the deployment | `store`, `send` |
| The capability pipeline (`platform/server-core`) | Before a command runs for an organization: is this deployment where it lives, and is it in a cut-over | A place of its own beside `authorize`, wired in `apps/api/src/server.ts` |

The same modules declare their providers with `declareProviders`, so that the operations view and a move's plan see them.

## What a real move still needs

A `RegionTransport`. It reads one organization's rows from every module's tables and its objects from the store, writes them to the other deployment, and compares both sides. Nothing here does that: `platform/database/src/tools/move.ts` copies a whole installation, not one organization. That, the global directory that sends an organization's requests to its cell, and the pipeline's routing check above, come with the cells of N9 ([cluster design](../../docs/design/cluster.md)).

## Open

- **Whether a deployment that sets no policy should limit to its own region.** Built: no setting, no limit. The requirements say a local deployment "needs nothing more" and do not say what an outside model is to it. The owner decides; the other way round is one default in `index.ts`.
- **Who authorizes a move.** Built: the organization's administrators plan it, a deployment administrator starts it, and both are recorded. Whether the organization's owner must approve a plan a deployment administrator made, or a second person must, is not settled by GLB-058.
- **How long old copies are kept.** Built: `region.oldCopiesDays`, 30, which an organization may lower. No figure published by Google or Microsoft for the copies a region move leaves was found; 30 days is what Google Drive keeps deleted files. To be confirmed.
- **Fonts** (GLB-043). The operations view reports that no font set is managed. Registering one, with its versions and licenses, belongs to the package that brings the font provider (`WORKSPACE_FONTS_PROVIDER`); nothing here decides its shape.
- Whether a deployment with several regions runs one API process per region or one process that routes. Decided when a customer needs more than one
