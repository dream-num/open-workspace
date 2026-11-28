import { WorkspaceError } from "@open-workspace/core/errors";
import { fileRef, isTrashed } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import { firstDaySampleCapabilities, type FirstDaySamples } from "@open-workspace/core/setup";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller, type Documents, type FirstDayFiles } from "@open-workspace/server-core/documents";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { driveIdOf, placementsOf } from "./access.ts";
import { DEFAULT_PAGE_SIZE } from "./search.ts";
import type { FilesRepository } from "./repository.ts";

export function firstDayFiles(repository: FilesRepository, documentsOf: (store: FilesRepository) => Documents, memberships?: Memberships, authorization?: Authorization): FirstDayFiles {
  const documents = documentsOf(repository);
  async function get(caller: Caller): Promise<FirstDaySamples> {
    if (await repository.firstDayWithdrawn(caller.workspace, caller.user)) return { state: "withdrawn" };
    const pair = await repository.firstDayPair(caller.workspace, caller.user);
    if (!pair) return { state: "new" };
    const files = await repository.catalog(caller.workspace, [pair.guide, pair.checklist]);
    const view: FirstDaySamples = { state: "active" };
    for (const purpose of ["guide", "checklist"] as const) {
      const file = files.find(entry => entry.id === pair[purpose]);
      if (file?.owner === caller.user && !isTrashed(files, file) && !driveIdOf(files, file.id) && await documents.allowed(caller, file.id, "read")) view[purpose] = file.id;
    }
    return view;
  }
  return {
    get,
    owners: (workspace, after = "") => repository.firstDayOwners(workspace, after, DEFAULT_PAGE_SIZE),
    async withPrivateChecklist(caller, id, commit) {
      const { context, user, workspace } = caller;
      if (!context || context.actor.id !== user || context.workspace !== workspace || context.actor.kind !== "person"
        || context.actor.agent || context.delegation || context.setup || !context.scopes.includes("write")) return false;
      const authority = authorization;
      if (!authority?.withTransactionReads || !authority.privateTo || !authority.protectedAmong || !repository.checklistTransaction || !memberships) return false;
      const privateTo = authority.privateTo.bind(authority);
      const protectedAmong = authority.protectedAmong.bind(authority);
      const read = authority.withTransactionReads.bind(authority);
      return repository.checklistTransaction(store => read(async () => {
        if (await store.firstDayWithdrawn(workspace, user) || (await store.firstDayPair(workspace, user))?.checklist !== id) return false;
        const path = await store.catalog(workspace, [id]);
        const file = path.find(entry => entry.id === id);
        if (file?.kind !== "sheet" || path.some(entry => entry.owner !== user || entry.source || entry.trashedAt || entry.kind === "project")) return false;
        const placement = placementsOf(path).get(id)!;
        if (!path.some(entry => entry.parentId === null) || !await privateTo(user, fileRef(workspace, id), placement)) return false;
        const role = (await memberships.of(user)).find(org => org.id === workspace)?.role;
        if (!role) return false;
        const current = { ...context, role };
        // A background update has no approved browser proof, including when only the parent is protected.
        if ((await protectedAmong(workspace, fileRef(workspace, id).type, new Map([[id, placement]]))).has(id)) return false;
        await commit(current, documentsOf(store));
        return true;
      }));
    },
    async publish(caller, { guide, checklist }) {
      await repository.atomically(async store => {
        if (await store.firstDayWithdrawn(caller.workspace, caller.user) || await store.firstDayPair(caller.workspace, caller.user)) return;
        if (!caller.context || caller.context.actor.kind !== "person") throw new WorkspaceError("forbidden", "First-day samples belong to a signed-in person.");
        if (memberships?.withTransactionReads && !caller.context.scopes.includes("admin")) {
          const role = await memberships.withTransactionReads(async () => (await memberships.of(caller.user)).find(org => org.id === caller.workspace)?.role);
          if (!administers(role)) throw new WorkspaceError("forbidden", "Only the organization's administrators set it up.");
        }
        if (guide.id === checklist.id || (await store.taken([guide.id, checklist.id])).length) throw new WorkspaceError("conflict", "A new sample id was already taken.");
        if (!await store.claimFirstDayPair(caller.workspace, caller.user, { guide: guide.id, checklist: checklist.id })) return;
        // The native content is ready. Both file events and the durable pair use the same short Drive transaction.
        const documents = documentsOf(store);
        await documents.create(caller, { id: guide.id, name: guide.name, kind: "doc", parentId: null }, guide);
        await documents.create(caller, { id: checklist.id, name: checklist.name, kind: "sheet", parentId: null }, checklist);
      });
      return get(caller);
    },
  };
}

/** Only the two enrolled native files can be withdrawn. Renaming and filing them elsewhere in personal Drive preserve enrollment. */
export function withdrawSamples(repository: FilesRepository, registry: CapabilityRegistry, documentsOf: (store: FilesRepository) => Documents,
  trash: (caller: Caller, id: string) => Promise<unknown>): Capability {
  async function eligible(store: FilesRepository, caller: Caller) {
    if (!caller.context || caller.context.actor.kind !== "person" || caller.context.setup) throw new WorkspaceError("forbidden", "Sign in to withdraw personal samples.");
    if (await store.firstDayWithdrawn(caller.workspace, caller.user)) return [];
    const pair = await store.firstDayPair(caller.workspace, caller.user);
    if (!pair) return [];
    const catalog = await store.catalog(caller.workspace, [pair.guide, pair.checklist]);
    const documents = documentsOf(store);
    const ids: string[] = [];
    for (const purpose of ["guide", "checklist"] as const) {
      const file = catalog.find(entry => entry.id === pair[purpose]);
      if (!file || file.kind !== (purpose === "guide" ? "doc" : "sheet") || file.owner !== caller.user
        || isTrashed(catalog, file) || driveIdOf(catalog, file.id)) continue;
      if (await documents.allowed(caller, file.id, "trash")) ids.push(file.id);
    }
    return ids;
  }

  return {
    definition: firstDaySampleCapabilities.remove,
    async resources(_input, context) {
      return (await eligible(repository, callerOf(context))).map(id => ({ resource: fileRef(context.workspace, id), action: "trash" }));
    },
    async run(_input, context) {
      const caller = callerOf(context);
      await repository.atomically(async store => {
        // Check each current target at the ordinary file capability under the same Drive transaction as trash and withdrawal.
        const ids = await eligible(store, caller);
        for (const id of ids) {
          const { refusal } = await registry.check("drive.file.trash", { id }, context);
          if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
        }
        for (const id of ids) await trash(caller, id);
        await store.withdrawFirstDay(caller.workspace, caller.user);
      });
      return { state: "withdrawn" };
    },
  };
}
