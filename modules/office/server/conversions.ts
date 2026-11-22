import { setTimeout as wait } from "node:timers/promises";
import {
  ExchangeServiceError, type ExchangeTask, type ExportInput, type ExportTaskResult, type ImportInput, type ImportTaskResult, type IUniverExchangeService,
} from "@univerjs-pro/collaboration-exchange-service";
import type { CollabContext } from "@univerjs-pro/collaboration-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { finished } from "@open-workspace/core/task";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { newKey, seal, unseal } from "./sealed.ts";

/*
 * Import and export as the workspace's tasks (W8 with W14; decision 0016). The editors ask the Exchange Service's
 * routes for a conversion and then for how it stands, as the SDK has them; behind those routes a conversion is
 * a task of the `exchange` queue: it waits its turn there with every other organization's, an organization gets
 * no more than its share, it is listed with the person's tasks and can be stopped, and a lease brings it back
 * after a restart. When its turn comes, the SDK's own service converts the file as the person who asked, as
 * they are now: its checks, among them whether the document's settings let them take a copy out, run then.
 */

export const CONVERSIONS_QUEUE = "exchange";
const KINDS = { import: "exchange.file.import", export: "exchange.file.export", board: "exchange.board.export" } as const;

export interface ConversionOptions {
  /** How many conversions this process runs at once. */
  concurrency: number;
  /** How often a running conversion is looked at, in milliseconds. */
  pollMs?: number;
}

/** The SDK's view of the caller, from the workspace's context of a task. */
const collabContext = (context: ExecutionContext): CollabContext => ({ userID: context.actor.id, customData: { context } });

/** Why the SDK's conversion failed, as a refusal the task keeps. */
function refusal(error: unknown): WorkspaceError {
  if (error instanceof WorkspaceError) return error;
  const code = (error as { code?: string } | undefined)?.code;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "The file could not be converted.";
  // A conversion the SDK refused stays refused; only one that broke down is worth another attempt.
  return new WorkspaceError(code === "PERMISSION_DENIED" ? "forbidden" : code === "FILE_NOT_FOUND" ? "not_found" : code ? "invalid_input" : "unavailable", message);
}

/** The Exchange Service the endpoint serves, with every conversion queued as a task. */
export function queuedConversions(service: IUniverExchangeService, tasks: Tasks, options: ConversionOptions): IUniverExchangeService {
  const concurrency = Math.max(1, options.concurrency);
  tasks.defineQueue({
    name: CONVERSIONS_QUEUE, concurrency, timeoutMs: 10 * 60_000,
    maxWaiting: 10_000, maxWaitingPerOrganization: 500, organizationShare: Math.max(1, Math.ceil(concurrency / 2)),
  });
  const pollMs = options.pollMs ?? 200;

  async function convert(kind: "import" | "export", input: ImportInput | ExportInput, context: ExecutionContext, signal: AbortSignal) {
    const as = collabContext(context);
    let id: string;
    try {
      id = kind === "import" ? await service.createImportTask(input as ImportInput, as) : await service.createExportTask(input as ExportInput, as);
    } catch (error) { throw refusal(error); }
    for (;;) {
      const task = await service.getTask(id, as);
      if (task.status === "done") return task.result;
      if (task.status === "failed") throw refusal(task.error);
      await wait(pollMs, undefined, { signal });
    }
  }
  tasks.define({
    kind: KINDS.import, queue: CONVERSIONS_QUEUE, maxAttempts: 2,
    description: "Converts an uploaded Office or PDF file into a document of the editors.",
    run: (input: ImportInput, { context, signal }) => convert("import", input, context, signal),
  });
  tasks.define({
    kind: KINDS.export, queue: CONVERSIONS_QUEUE, maxAttempts: 2,
    description: "Converts a document of the editors into an Office or PDF file to download.",
    run: (input: ExportInput, { context, signal }) => convert("export", input, context, signal),
  });

  async function enqueue(kind: "import" | "export", input: ImportInput | ExportInput, context: CollabContext) {
    const caller = context.customData?.context as ExecutionContext | undefined;
    if (!caller) throw new ExchangeServiceError("UNAUTHENTICATED", "Sign in to convert files.");
    // Someone waiting for a file goes before the batch work of programs.
    return (await tasks.enqueue(KINDS[kind], input, caller, { priority: caller.channel === "page" ? "interactive" : "batch" })).id;
  }

  return {
    use: (action, middleware) => service.use(action, middleware),
    createImportTask: (input, context) => enqueue("import", input, context),
    createExportTask: (input, context) => enqueue("export", input, context),
    async getTask(taskID, context): Promise<ExchangeTask> {
      const caller = context.customData?.context as ExecutionContext | undefined;
      const task = await tasks.get(taskID);
      const kind = task?.kind === KINDS.import ? "import" : task?.kind === KINDS.export ? "export" : undefined;
      // As the SDK has it: only the one who asked sees a conversion.
      if (!task || !kind || !caller || task.workspace !== caller.workspace || task.actor.id !== caller.actor.id) {
        throw new ExchangeServiceError("TASK_NOT_FOUND", "There is no such conversion of yours.");
      }
      if (task.state === "done") {
        return kind === "import"
          ? { taskID, kind, status: "done", result: task.output as ImportTaskResult }
          : { taskID, kind, status: "done", result: task.output as ExportTaskResult };
      }
      if (task.state === "failed" || task.state === "cancelled") {
        return { taskID, kind, status: "failed", error: task.error ?? { code: "cancelled", message: "The conversion was stopped." } };
      }
      return { taskID, kind, status: "pending" };
    },
    dispose: () => service.dispose(),
  };
}

/**
 * A whiteboard made into PowerPoint, a conversion the Exchange Service does not take yet, as a task of the same
 * `exchange` queue: the request that asked waits for it, and gives its place up when it waited `waitMs` for its turn.
 * The file comes back sealed for that request (sealed.ts).
 */
export function queuedBoardExports(tasks: Tasks, convert: (board: unknown) => Promise<Uint8Array>, options: { waitMs: number; pollMs?: number }) {
  tasks.define({
    kind: KINDS.board, queue: CONVERSIONS_QUEUE, maxAttempts: 1,
    description: "Converts a whiteboard's page into a PowerPoint file to download.",
    async run(input: { board: unknown; key: string }) {
      try {
        return seal(Buffer.from(await convert(input.board)).toString("base64"), Buffer.from(input.key, "base64"));
      } catch (error) {
        // What the converter refuses is the content's, and trying again would not change it.
        throw error instanceof WorkspaceError ? error : new WorkspaceError("invalid_input", error instanceof Error ? error.message : String(error));
      }
    },
  });
  return async (board: unknown, context: ExecutionContext): Promise<Uint8Array> => {
    const key = newKey();
    let task = await tasks.enqueue(KINDS.board, { board, key: key.toString("base64") }, context, { priority: "interactive" });
    const until = Date.now() + options.waitMs;
    for (let pause = 20; !finished(task.state); pause = Math.min(options.pollMs ?? 250, pause * 2)) {
      if (task.state !== "running" && Date.now() > until && (await tasks.cancel(task.id))?.state === "cancelled") {
        throw new WorkspaceError("unavailable", `The conversion waited ${Math.round(options.waitMs / 1000)} s for its turn and was not run. Try again in a little while.`);
      }
      await wait(pause);
      task = await tasks.get(task.id) ?? task;
    }
    if (task.state === "done") return Buffer.from(unseal(task.output, key) as string, "base64");
    const error = task.error ?? { code: "unavailable", message: "The conversion was stopped." };
    throw new WorkspaceError(error.code as ErrorCode, error.message);
  };
}
