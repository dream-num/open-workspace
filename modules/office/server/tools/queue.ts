import { setTimeout as wait } from "node:timers/promises";
import type { ExecutionContext } from "@open-workspace/core/context";
import { errorCodes, type ErrorCode, WorkspaceError } from "@open-workspace/core/errors";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { fingerprintOf } from "@open-workspace/server-core/idempotency";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Collaboration } from "../collaboration.ts";
import { resumeTool } from "./recovery.ts";
import type { Tasks } from "@open-workspace/server-core/tasks";

interface Invocation {
  input: Record<string, unknown>;
  channel: ExecutionContext["channel"];
}

/** A key is scoped to its principal, input and capability, including two grants used by the same person. */
function jobId(capability: string, input: Record<string, unknown>, context: ExecutionContext) {
  return context.idempotencyKey && fingerprintOf(capability, [context.workspace, context.actor.id, context.delegation?.grant ?? null, context.idempotencyKey, input]);
}

async function waitForResult(tasks: Tasks, id: string) {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const task = await tasks.get(id);
    if (!task) throw new WorkspaceError("not_found", "The document task no longer exists.");
    if (task.state === "done") return task.output;
    if (task.state === "cancelled") throw new WorkspaceError("conflict", "The document task was cancelled.");
    if (task.state === "failed") {
      const code = task.error?.code as ErrorCode;
      throw new WorkspaceError(errorCodes.includes(code) ? code : "internal", task.error?.message ?? "The document task failed.");
    }
    await wait(100);
  }
  throw new WorkspaceError("unavailable", `The document task is still pending. Check workspace.task.get for ${id}.`);
}

/** Keep the v1 tool's answer while a worker opens the document. Its ordinary W14 task is visible while it runs. */
export function queuedTools(tools: Capability[], registry: CapabilityRegistry, tasks: Tasks, documents: Documents, collaboration: Collaboration | undefined): Capability[] {
  const queue = "office-headless";
  tasks.defineQueue({ name: queue, concurrency: 1, organizationShare: 1, timeoutMs: 2 * 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 100 });
  return tools.map((tool) => {
    const { definition } = tool;
    if (definition.execution === "task") return tool;
    tasks.define({
      kind: definition.id, queue, maxAttempts: 3, description: definition.description,
      async run({ input, channel }: Invocation, run) {
        const caller = { ...run.context, channel };
        const { refusal } = await registry.check(definition.id, input, caller);
        if (refusal) throw new WorkspaceError(refusal.code, refusal.message);
        return resumeTool({ ...run, context: caller }, documents, collaboration, async () => tool.run(input, caller));
      },
    });
    return {
      ...tool,
      async resumePending(input, context) {
        const id = jobId(definition.id, input, context);
        if (!id || !await tasks.get(id)) return undefined;
        return { output: await waitForResult(tasks, id) };
      },
      async run(input, context) {
        if (definition.id === "office.document.create" && input.rows === undefined && !input.text) return tool.run(input, context);
        const id = jobId(definition.id, input, context);
        const queued = await tasks.enqueue(definition.id, { input, channel: context.channel }, context,
          { priority: context.channel === "automation" ? "batch" : "interactive", ...(id ? { id, idempotencyKey: id } : {}) });
        return waitForResult(tasks, queued.id);
      },
    };
  });
}
