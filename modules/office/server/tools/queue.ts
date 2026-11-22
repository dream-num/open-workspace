import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { CatalogError } from "@open-workspace/core/files";
import { finished, type TaskView } from "@open-workspace/core/task";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { ToolInputError } from "./define.ts";

/*
 * The document tools as tasks of the `documents` queue (T5, decision 0016). Working on a document in a Univer without
 * a page is heavy: it holds the document's whole model in memory and can take seconds. So a call does not do it in the
 * request that asked: it waits its turn in the queue with everyone else's, where an organization gets no more than its
 * share, and the worker runs it, beside the API or in a process of its own. The person sees it with their tasks,
 * queued with its position, then running, then done or failed with the reason, and can stop it while it waits.
 *
 * The caller still gets its answer: the call waits for its task to end. One that waited longer than the deployment
 * allows for its turn gives its place up and says so, having changed nothing. Work that already runs as a task, a
 * flow's step say, is off the request already and is done there.
 *
 * What a tool answers can be what is in a document. A task's output is seen by the organization's administrators,
 * who may not see the document, so the answer is sealed with a key only the waiting call holds: the key travels in
 * the task's input, which nobody is shown.
 */

export const DOCUMENTS_QUEUE = "documents";

export interface DocumentQueueOptions {
  /** How many document tasks one process runs at once. */
  concurrency: number;
  /** How long a call waits for its task's turn before it gives its place up, in milliseconds. */
  waitMs: number;
  /** How long one task may run, in milliseconds. */
  timeoutMs: number;
  /** How often a waiting call looks at its task, at most, in milliseconds. */
  pollMs?: number;
}

interface Sealed { sealed: string }

function seal(output: unknown, key: Buffer): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(output ?? null), "utf8"), cipher.final()]);
  return { sealed: Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64") };
}
function open(output: unknown, key: Buffer): unknown {
  const bytes = Buffer.from((output as Sealed | undefined)?.sealed ?? "", "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
}

/** What a tool refuses, as the task keeps it: the caller's to fix, or the catalog's rule, as the pipeline says them. */
function refusal(error: unknown) {
  if (error instanceof ToolInputError) return new WorkspaceError("invalid_input", error.message);
  if (error instanceof CatalogError) return new WorkspaceError("conflict", error.message);
  return error;
}

/**
 * The capabilities, each now waiting in the `documents` queue for its turn. Without the workspace's tasks they run as
 * they are, in the request.
 */
export function queued(capabilities: Capability[], tasks: Tasks | undefined, options: DocumentQueueOptions): Capability[] {
  if (!tasks) return capabilities;
  const concurrency = Math.max(1, options.concurrency);
  tasks.defineQueue({
    name: DOCUMENTS_QUEUE, concurrency, timeoutMs: options.timeoutMs,
    // The numbers of the models' queues: a deep queue, and no organization's waiting tasks past a tenth of it.
    maxWaiting: 10_000, maxWaitingPerOrganization: 1_000, organizationShare: Math.max(1, Math.ceil(concurrency / 2)),
  });
  const pollMs = options.pollMs ?? 250;

  return capabilities.map((capability) => {
    const { definition } = capability;
    tasks.define({
      kind: definition.id, queue: DOCUMENTS_QUEUE, maxAttempts: 1,
      description: `Runs ${definition.id} for whoever called it: ${definition.description.split(". ")[0]}.`,
      async run(input: { input: unknown; key: string }, { context }) {
        try {
          return seal(await capability.run(input.input as Record<string, unknown>, context), Buffer.from(input.key, "base64"));
        } catch (error) { throw refusal(error); }
      },
    });

    /** Waits for the task to end: as long as it runs, but only so long for its turn. */
    async function outcome(task: TaskView, context: ExecutionContext) {
      const until = Date.now() + options.waitMs;
      let pause = 20;
      for (let current = task; ; ) {
        if (finished(current.state)) return current;
        if (current.state !== "running" && Date.now() > until) {
          const stopped = await tasks!.cancel(current.id);
          // It may have started in the moment between; then it is waited for like any other.
          if (stopped?.state === "cancelled") {
            throw new WorkspaceError("unavailable", `${definition.id} waited ${Math.round(options.waitMs / 1000)} s for its turn among the documents being worked on and was not run, so nothing changed. Try again in a little while.`);
          }
        }
        await wait(pause);
        pause = Math.min(pollMs, pause * 2);
        const seen = await tasks!.get(current.id);
        if (!seen || seen.workspace !== context.workspace) throw new WorkspaceError("internal", "The task of this call went missing.");
        current = seen;
      }
    }

    return {
      ...capability,
      async run(input, context) {
        // A flow's step, or a task of another kind, is off the request already.
        if (context.taskId) return capability.run(input, context);
        const key = randomBytes(32);
        // Someone is waiting for the answer, so it goes before the batch work of programs that are not.
        const task = await tasks.enqueue(definition.id, { input, key: key.toString("base64") }, context, { priority: "interactive" });
        const ended = await outcome(task, context);
        if (ended.state === "done") return open(ended.output, key);
        if (ended.state === "cancelled") throw new WorkspaceError("unavailable", `${definition.id} was stopped before it ended. Nothing it had not finished was kept.`);
        const error = ended.error ?? { code: "internal", message: "The task failed without a reason." };
        throw new WorkspaceError(error.code as ErrorCode, error.message);
      },
    } satisfies Capability;
  });
}
