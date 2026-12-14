import { setTimeout as wait } from "node:timers/promises";
import {
  ExchangeServiceError, type ExchangeTask, type ExportInput, type ExportTaskResult, type ImportInput, type ImportTaskResult, type IUniverExchangeService,
} from "@univerjs-pro/collaboration-exchange-service";
import type { IUniverFileService } from "@univerjs-pro/collaboration-file-service";
import { token } from "@open-workspace/server-core/module";
import { buffer } from "node:stream/consumers";
import type { CollabContext } from "@univerjs-pro/collaboration-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { errorCodes, type ErrorCode, WorkspaceError } from "@open-workspace/core/errors";
import type { Tasks } from "@open-workspace/server-core/tasks";

/*
 * Import and export as the workspace's tasks (W8 with W14; decision 0016). The editors ask the Exchange Service's
 * routes for a conversion and then for how it stands, as the SDK has them; behind those routes a conversion is
 * a task of the `exchange` queue: it waits its turn there with every other organization's, an organization gets
 * no more than its share, it is listed with the person's tasks and can be stopped, and a lease brings it back
 * after a restart. When its turn comes, the SDK's own service converts the file as the person who asked, as
 * they are now: its checks, among them whether the document's settings let them take a copy out, run then.
 */

export const CONVERSIONS_QUEUE = "exchange";
const KINDS = { import: "exchange.file.import", export: "exchange.file.export" } as const;

/** PDF jobs must print the revision recorded in the export context, even after waiting in the queue. */
type DocumentExportInput = ExportInput & { expectedRevision?: number };

export interface ConversionOptions {
  /** How many conversions this process runs at once. */
  concurrency: number;
  /** How often a running conversion is looked at, in milliseconds. */
  pollMs?: number;
  /** Additional formats executed by the same queue worker before export disclosure. */
  additionalExport?: (input: DocumentExportInput, context: ExecutionContext, signal: AbortSignal) => Promise<ExportTaskResult | undefined>;
  /** BP65 (W.3): post-processes completed exports to embed/preserve C2PA and China GB 45438 metadata. */
  postProcessExport?: (input: ExportInput, result: ExportTaskResult, context: ExecutionContext) => Promise<ExportTaskResult>;
}

/** The SDK's view of the caller, from the workspace's context of a task. */
const collabContext = (context: ExecutionContext): CollabContext => ({ userID: context.actor.id, customData: { context } });

/** Why the SDK's conversion failed, as a refusal the task keeps. */
function refusal(error: unknown): WorkspaceError {
  if (error instanceof WorkspaceError) return error;
  const code = (error as { code?: string } | undefined)?.code;
  const detail = (error as { message?: unknown } | undefined)?.message;
  const message = typeof detail === "string" ? detail : typeof error === "string" ? error : "The file could not be converted.";
  if (errorCodes.includes(code as ErrorCode)) return new WorkspaceError(code as ErrorCode, message);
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
    run: async (input: ExportInput, { context, signal }) => {
      const result = (await options.additionalExport?.(input, context, signal) ?? await convert("export", input, context, signal)) as ExportTaskResult;
      return options.postProcessExport ? await options.postProcessExport(input, result, context) : result;
    },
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

/** Converts the authorized unit through the same queue and SDK file service the editors use. */
export type DocumentExporter = (input: DocumentExportInput, caller: ExecutionContext) => Promise<Uint8Array>;
export const DOCUMENT_EXPORT = token<{ convert?: DocumentExporter }>("exchange.document-export", "queued Office conversion for document tools");

export function documentExporter(service: IUniverExchangeService, files: IUniverFileService, tasks: Tasks): DocumentExporter {
  return async (input, caller) => {
    const as = collabContext(caller);
    const id = await service.createExportTask(input, as);
    for (;;) {
      if (caller.taskId && (await tasks.get(caller.taskId))?.cancelRequested) {
        await tasks.cancel(id);
        throw new WorkspaceError("conflict", "The export was cancelled.");
      }
      const task = await service.getTask(id, as);
      if (task.status === "failed") throw refusal(task.error);
      if (task.status === "done" && task.kind === "export") {
        const { fileID } = task.result;
        try {
          return await buffer((await files.openDownload({ fileID }, as)).content);
        } finally {
          // The SDK expires temporary export files even if their immediate cleanup fails.
          await files.deleteFile(fileID, as).catch(() => undefined);
        }
      }
      await wait(100);
    }
  };
}
