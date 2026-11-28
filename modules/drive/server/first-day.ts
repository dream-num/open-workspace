import { WorkspaceError } from "@open-workspace/core/errors";
import { isTrashed } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import type { FirstDaySamples } from "@open-workspace/core/setup";
import type { Caller, Documents, FirstDayFiles } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { driveIdOf } from "./access.ts";
import type { FilesRepository } from "./repository.ts";

export function firstDayFiles(repository: FilesRepository, documentsOf: (store: FilesRepository) => Documents, memberships?: Memberships): FirstDayFiles {
  const documents = documentsOf(repository);
  async function get(caller: Caller): Promise<FirstDaySamples> {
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
        if (await store.firstDayPair(caller.workspace, caller.user)) return;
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
