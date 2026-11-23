import { AsyncLocalStorage } from "node:async_hooks";
import type { IMutationInfo } from "@univerjs/core";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { TaskRun } from "@open-workspace/server-core/tasks";
import type { Collaboration } from "../collaboration.ts";
import type { ToolChange } from "../tool-changes.ts";

export type Checkpoint = { stage: "done"; file: string; output: unknown } | {
  stage: "submit"; file: string; output: unknown; mutations: IMutationInfo[]; revision: number; change: ToolChange;
};
const attempt = new AsyncLocalStorage<TaskRun>();

/** Called in the same workspace transaction as a catalog creation or snapshot change. */
export async function savedResult(file: string, output: unknown) {
  await attempt.getStore()?.saveCheckpoint({ stage: "done", file, output } satisfies Checkpoint);
}

/** The workspace and SDK use separate transactions. Save the original mutations and response before sending them to the SDK. */
export async function submitToolChange(collaboration: Collaboration, context: ExecutionContext, file: string, mutations: IMutationInfo[], revision: number, change: ToolChange, output: unknown) {
  const run = attempt.getStore();
  if (run) {
    change = { ...change, operationId: run.task.id };
    await run.saveCheckpoint({ stage: "submit", file, mutations, revision, change, output } satisfies Checkpoint);
  }
  const committed = await collaboration.submit(callerOf(context), file, mutations, revision, change);
  await savedResult(file, output);
  return committed;
}

export async function resumeTool(run: TaskRun, documents: Documents, collaboration: Collaboration | undefined, work: () => Promise<unknown>) {
  const saved = run.checkpoint as Checkpoint | undefined;
  run.signal.throwIfAborted();
  if (!saved) return attempt.run(run, work);
  const caller = callerOf(run.context);
  if (!await documents.allowed(caller, saved.file, saved.stage === "submit" ? "edit" : "read")) {
    throw new WorkspaceError("forbidden", "You no longer have access to this document.");
  }
  if (saved.stage === "submit") {
    if (!collaboration) throw new WorkspaceError("not_configured", "The collaboration service is needed to finish this change.");
    await collaboration.submit(caller, saved.file, saved.mutations, saved.revision, saved.change);
    await run.saveCheckpoint({ stage: "done", file: saved.file, output: saved.output } satisfies Checkpoint);
  }
  return saved.output;
}
