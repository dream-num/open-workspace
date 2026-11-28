import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { CommitChangesetResult, IDatabaseAdapter } from "@univerjs-pro/collaboration-service";
import type { Caller } from "@open-workspace/server-core/documents";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Collaboration } from "./collaboration.ts";

type Submit = NonNullable<Collaboration["submitChecklist"]>;
const prefix = "workspace-checklist:";
const commits = new AsyncLocalStorage<{ file: string; base: number; key: string; apply: Parameters<Submit>[5] }>();

/** The reserved submission always needs the matching in-process guard, including when an SDK worker retries a revision. */
export function checklistCommitDatabase(adapter: IDatabaseAdapter, commitChecklist?: IDatabaseAdapter["commitChangeset"]): IDatabaseAdapter {
  return new Proxy(adapter, {
    get(target, property) {
      if (property !== "commitChangeset") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      const commit: IDatabaseAdapter["commitChangeset"] = async (context, input) => {
        if (!context.memberID.startsWith(prefix)) return target.commitChangeset(context, input);
        const held = commits.getStore();
        if (!commitChecklist || !held || held.key !== context.memberID || held.file !== input.changeset.unitID) throw new WorkspaceError("forbidden", "There is no authorized checklist write.");
        if (input.changeset.revision !== held.base + 1) throw new WorkspaceError("conflict", "The checklist's content changed. Read it again.");
        let result: CommitChangesetResult | undefined;
        await held.apply(async () => { result = await commitChecklist(context, input); });
        if (!result) throw new WorkspaceError("forbidden", "The checklist is no longer private.");
        return result;
      };
      return commit;
    },
  });
}

/** The adapter completes the final CAS before the authorizing transaction can release its locks. */
export function checklistSubmission(collaboration: Collaboration): Submit {
  return (caller: Caller, id, mutations, revision, rows, apply) => {
    const key = prefix + createHash("sha256").update(JSON.stringify([caller.workspace, caller.user, id, revision, rows])).digest("hex");
    return commits.run({ file: id, base: revision, key, apply },
      () => collaboration.submit(caller, id, mutations, revision, { submissionId: key }));
  };
}
