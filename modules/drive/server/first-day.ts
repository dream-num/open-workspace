import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { fileRef } from "@open-workspace/core/files";
import { firstDaySampleCapabilities, type FirstDaySamples } from "@open-workspace/core/setup";
import { callOf, type Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller, type Documents, type FirstDayFiles } from "@open-workspace/server-core/documents";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { firstDayOriginals, placementsOf, type FilesAccess } from "./access.ts";
import { DEFAULT_PAGE_SIZE } from "./search.ts";
import type { DriveQuotaCheck } from "./storage-quota.ts";
import type { FilesRepository } from "./repository.ts";

export function firstDayFiles(repository: FilesRepository, documentsOf: (store: FilesRepository) => Documents, memberships?: Memberships, authorization?: Authorization, checkQuota?: DriveQuotaCheck): FirstDayFiles {
  const documents = documentsOf(repository);
  async function get(caller: Caller): Promise<FirstDaySamples> {
    if (await repository.firstDayWithdrawn(caller.workspace, caller.user)) return { state: "withdrawn" };
    const pair = await repository.firstDayPair(caller.workspace, caller.user);
    if (!pair) return { state: "new" };
    const files = await repository.catalog(caller.workspace, [pair.guide, pair.checklist]);
    const originals = firstDayOriginals(files, caller.user, pair);
    const view: FirstDaySamples = { state: "active" };
    for (const purpose of ["guide", "checklist"] as const) {
      const file = originals.find(entry => entry.id === pair[purpose]);
      if (file && await documents.allowed(caller, file.id, "read")) view[purpose] = file.id;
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
    async publish(caller, { guide, checklist }, verifySource) {
      if (!caller.context || caller.context.actor.kind !== "person" || caller.context.actor.id !== caller.user || caller.context.workspace !== caller.workspace) {
        throw new WorkspaceError("forbidden", "First-day samples belong to a signed-in person.");
      }
      const read = memberships?.withTransactionReads?.bind(memberships);
      if (!repository.checklistTransaction || !read) throw new WorkspaceError("unavailable", "The setup checklist cannot be verified here.");
      const sampleBytes = Buffer.byteLength(JSON.stringify(guide.snapshot), "utf8") + Buffer.byteLength(JSON.stringify(checklist.snapshot), "utf8");
      if (sampleBytes > 0) await checkQuota?.(caller, { parentId: null }, sampleBytes, "write");
      await repository.checklistTransaction(store => read(async () => {
        if (await store.firstDayWithdrawn(caller.workspace, caller.user) || await store.firstDayPair(caller.workspace, caller.user)) return;
        await verifySource();
        if (guide.id === checklist.id || (await store.taken([guide.id, checklist.id])).length) throw new WorkspaceError("conflict", "A new sample id was already taken.");
        if (!await store.claimFirstDayPair(caller.workspace, caller.user, { guide: guide.id, checklist: checklist.id })) return;
        // The native content is ready. Both file events and the durable pair use the same short Drive transaction.
        const documents = documentsOf(store);
        await documents.create(caller, { id: guide.id, name: guide.name, kind: "doc", parentId: null }, guide);
        await documents.create(caller, { id: checklist.id, name: checklist.name, kind: "sheet", parentId: null }, checklist);
      }));
      return get(caller);
    },
  };
}

/** Only the two enrolled native files can be withdrawn. Renaming and filing them elsewhere in personal Drive preserve enrollment. */
export function withdrawSamples(repository: FilesRepository, access: FilesAccess,
  trash: (store: FilesRepository, caller: Caller, id: string) => Promise<void>): Capability {
  async function originals(store: FilesRepository, caller: Caller) {
    const pair = await store.firstDayPair(caller.workspace, caller.user);
    if (!pair) return [];
    const catalog = await store.catalog(caller.workspace, [pair.guide, pair.checklist]);
    return firstDayOriginals(catalog, caller.user, pair).sort((a, b) => a.id.localeCompare(b.id));
  }

  async function select(caller: Caller) {
    if (!caller.context || caller.context.actor.kind !== "person" || caller.context.setup) throw new WorkspaceError("forbidden", "Sign in to withdraw personal samples.");
    const withdrawn = await repository.firstDayWithdrawn(caller.workspace, caller.user);
    const files = withdrawn ? [] : await originals(repository, caller);
    const allowed: { id: string; name: string }[] = [];
    for (const file of files) {
      try {
        await access.check(caller, file.id, "read");
        await access.check(caller, file.id, "trash");
        allowed.push({ id: file.id, name: file.name });
      } catch (error) {
        if (!isWorkspaceError(error) || (error.code !== "not_found" && error.code !== "forbidden")) throw error;
      }
    }
    return { withdrawn, seen: files.map(file => file.id), allowed };
  }
  const admitted = new WeakMap<object, ReturnType<typeof select>>();
  function selection(caller: Caller) {
    const call = caller.context && callOf(caller.context);
    const known = call && admitted.get(call);
    if (known) return known;
    const selected = select(caller);
    if (call) admitted.set(call, selected);
    return selected;
  }

  return {
    definition: firstDaySampleCapabilities.remove,
    async acts(_input, context) {
      // Only an existing marker makes this a no-op. Writing the first one still needs the declared grant.
      return (await selection(callerOf(context))).withdrawn ? [] : [...firstDaySampleCapabilities.remove.acts];
    },
    async resources(_input, context) {
      const { allowed } = await selection(callerOf(context));
      return allowed.map(({ id }) => ({ resource: fileRef(context.workspace, id), action: "trash" }));
    },
    async confirmation(_input, context) {
      return { shown: { attachments: (await selection(callerOf(context))).allowed } };
    },
    async authorizeResult(_input, context) {
      if (!await repository.firstDayWithdrawn(context.workspace, context.actor.id)) throw new WorkspaceError("conflict", "Read the current sample set.");
    },
    async run(_input, context) {
      const caller = callerOf(context);
      const { seen, allowed } = await selection(caller);
      await repository.atomically(async store => {
        if (await store.firstDayWithdrawn(caller.workspace, caller.user)) return;
        const current = await originals(store, caller);
        // A newly appeared target was never covered by this call's grants or confirmation. A retry resolves it afresh.
        if (current.some(file => !seen.includes(file.id))) throw new WorkspaceError("conflict", "The sample files changed. Try the withdrawal again.");
        for (const { id } of allowed) {
          if (!current.some(file => file.id === id)) continue;
          await access.checkMove(store, caller, id, null, ["read", "trash"]);
          await trash(store, caller, id);
        }
        await store.withdrawFirstDay(caller.workspace, caller.user);
      });
      return { state: "withdrawn" };
    },
  };
}
