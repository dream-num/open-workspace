import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { fileRef, isTrashed } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import { firstDaySampleCapabilities, type FirstDaySamples } from "@open-workspace/core/setup";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller, type Documents, type FirstDayFiles } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { driveIdOf, type FilesAccess } from "./access.ts";
import type { FilesRepository } from "./repository.ts";

export function firstDayFiles(repository: FilesRepository, documentsOf: (store: FilesRepository) => Documents, memberships?: Memberships): FirstDayFiles {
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
export function withdrawSamples(repository: FilesRepository, registry: CapabilityRegistry, access: FilesAccess,
  trash: (store: FilesRepository, caller: Caller, id: string) => Promise<void>): Capability {
  async function originals(store: FilesRepository, caller: Caller) {
    if (!caller.context || caller.context.actor.kind !== "person" || caller.context.setup) throw new WorkspaceError("forbidden", "Sign in to withdraw personal samples.");
    if (await store.firstDayWithdrawn(caller.workspace, caller.user)) return [];
    const pair = await store.firstDayPair(caller.workspace, caller.user);
    if (!pair) return [];
    const catalog = await store.catalog(caller.workspace, [pair.guide, pair.checklist]);
    return catalog.filter(file => (file.id === pair.guide && file.kind === "doc" || file.id === pair.checklist && file.kind === "sheet")
      && file.owner === caller.user && !isTrashed(catalog, file) && !driveIdOf(catalog, file.id)).map(file => file.id);
  }
  async function eligible(caller: Caller, ids: string[]) {
    const allowed: string[] = [];
    for (const id of ids) {
      try {
        await access.check(caller, id, "trash");
        allowed.push(id);
      } catch (error) {
        if (!isWorkspaceError(error) || (error.code !== "not_found" && error.code !== "forbidden")) throw error;
      }
    }
    return allowed;
  }

  return {
    definition: firstDaySampleCapabilities.remove,
    async resources(_input, context) {
      const caller = callerOf(context);
      const ids = await eligible(caller, await originals(repository, caller));
      return ids.map(id => ({ resource: fileRef(context.workspace, id), action: "trash" }));
    },
    async run(_input, context) {
      const caller = callerOf(context);
      for (;;) {
        const seen = await originals(repository, caller);
        const permitted = await eligible(caller, seen);
        for (const id of permitted) {
          const { refusal } = await registry.check("drive.file.trash", { id }, context);
          if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
        }
        const done = await repository.atomically(async store => {
          const current = await originals(store, caller);
          // A concurrent ensure or restore may have just exposed a target the program has not authorized yet.
          if (current.some(id => !seen.includes(id))) return false;
          for (const id of current.filter(id => permitted.includes(id))) {
            await access.checkMove(store, caller, id, null, ["read", "trash"]);
            await trash(store, caller, id);
          }
          await store.withdrawFirstDay(caller.workspace, caller.user);
          return true;
        });
        if (done) return { state: "withdrawn" };
      }
    },
  };
}
