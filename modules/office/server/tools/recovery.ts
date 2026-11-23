import { AsyncLocalStorage } from "node:async_hooks";
import type { IMutationInfo } from "@univerjs/core";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, type ErrorBody, WorkspaceError } from "@open-workspace/core/errors";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { TaskRun } from "@open-workspace/server-core/tasks";
import type { Collaboration } from "../collaboration.ts";
import type { ToolChange } from "../tool-changes.ts";

type Progress = { stage: "done"; file: string; output: unknown } | {
  stage: "submit"; file: string; output: unknown; mutations: IMutationInfo[]; revision: number; change: ToolChange;
};
export type Checkpoint = Progress | { stage: "failed"; file?: string; error: ErrorBody; previous?: Progress };

function progress(value: unknown) {
  const saved = value as Checkpoint | undefined;
  return saved?.stage === "failed" ? saved.previous : saved;
}

/** An SDK refusal can name private document content. Only the principal with current file access reads its full diagnostic. */
export async function privateDiagnostics(run: TaskRun, file: string | undefined, work: () => Promise<void>) {
  try {
    await work();
  } catch (error) {
    if (run.signal.aborted) throw error;
    const detail = isWorkspaceError(error) ? error.toBody() : new WorkspaceError("internal", error instanceof Error ? error.message : String(error)).toBody();
    // A failed catalog transaction can roll back both a snapshot and its checkpoint.
    const previous = progress(await run.readCheckpoint());
    await run.saveCheckpoint({ stage: "failed", file: file ?? previous?.file, error: detail, previous } satisfies Checkpoint);
    throw new WorkspaceError(detail.code, "The Office tool failed. Its caller can read the details with office.tool.result.");
  }
}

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
  const saved = progress(run.checkpoint);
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
