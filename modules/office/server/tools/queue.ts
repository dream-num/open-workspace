import { setTimeout as wait } from "node:timers/promises";
import { capabilityActTargets, selectCapabilityActs } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FILE_RESOURCE_TYPE, fileRef } from "@open-workspace/core/files";
import { officeJobCapabilities } from "@open-workspace/core/office-jobs";
import { inQueuedOwnConversation, isInOwnConversation, type Capability, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import { fingerprintOf } from "@open-workspace/server-core/idempotency";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { Collaboration } from "../collaboration.ts";
import { privateDiagnostics, resumeTool, type Checkpoint } from "./recovery.ts";
import { protectedEdit, visibleFile } from "./session.ts";

interface Invocation {
  input: Record<string, unknown>;
  channel: ExecutionContext["channel"];
  flowStep?: ExecutionContext["flowStep"];
  ownConversation?: boolean;
}

function jobId(capability: string, input: Record<string, unknown>, context: ExecutionContext) {
  return context.idempotencyKey && fingerprintOf(capability, [context.workspace, context.actor.kind, context.actor.id, context.delegation?.grant ?? null, context.idempotencyKey, input]);
}

export async function waitForTask(tasks: Tasks, id: string) {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const task = await tasks.get(id);
    if (!task) throw new WorkspaceError("not_found", "The document task no longer exists.");
    if (task.state === "done" || task.state === "failed") return task;
    if (task.state === "cancelled") throw new WorkspaceError("conflict", "The document task was cancelled.");
    await wait(100);
  }
  throw new WorkspaceError("unavailable", `The document task is still pending. Check workspace.task.get for ${id}.`);
}

/** Legacy direct calls and explicit asynchronous callers use the same bounded task and the same authorized result. */
export function queuedTools(tools: Capability[], registry: CapabilityRegistry, tasks: Tasks, documents: Documents, collaboration: Collaboration | undefined): Capability[] {
  const queue = "office-headless";
  tasks.defineQueue({ name: queue, concurrency: 1, organizationShare: 1, timeoutMs: 2 * 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 100 });

  const headless = new Map(tools.filter((tool) => tool.definition.execution !== "task").map((tool) => [tool.definition.id, tool]));
  const canRead = async (file: string, context: ExecutionContext) => {
    if (!await documents.find(callerOf(context), file)) throw new WorkspaceError("forbidden", "You no longer have access to this document.");
  };
  const result = async (id: string, context: ExecutionContext, scope: "read" | "write" = "read") => {
    const owned = await tasks.ownedTask(id, context, scope);
    if (!owned || !["done", "failed"].includes(owned.state) || !headless.has(owned.kind)) throw new WorkspaceError("not_found", "There is no completed Office task of yours with this ID.");
    const saved = owned.checkpoint as Checkpoint | undefined;
    if (saved?.stage === "failed") {
      if (saved.file) await canRead(saved.file, context);
      throw new WorkspaceError(saved.error.code, saved.error.message, saved.error);
    }
    if (saved?.stage !== "done") throw new WorkspaceError("unavailable", "The Office task has no completed result.");
    await canRead(saved.file, context);
    return saved.output;
  };
  async function submit(capability: string, input: Record<string, unknown>, caller: ExecutionContext, retryFailed = false) {
    const tool = headless.get(capability);
    if (!tool) throw new WorkspaceError("invalid_input", "Choose an installed headless Office document tool.");
    const { refusal } = await registry.check(capability, input, caller);
    if (refusal) throw new WorkspaceError(refusal.code, refusal.message);
    if (typeof input.id === "string") {
      const file = await visibleFile(documents, caller, input.id);
      if (tool.definition.kind === "command" && !await documents.allowed(callerOf(caller), input.id, "edit")) {
        throw new WorkspaceError("forbidden", file.protected ? protectedEdit(file.name) : "Editing this document requires edit access.", file.protected ? { detail: { protected: true } } : {});
      }
    }
    if (capability === "office.document.create" && typeof input.folder === "string" && !await documents.allowed(callerOf(caller), input.folder, "create_child")) {
      throw new WorkspaceError("forbidden", "You cannot create a document in this folder.");
    }
    const id = jobId(capability, input, caller);
    const invocation: Invocation = {
      input,
      channel: caller.channel,
      ...(caller.flowStep ? { flowStep: caller.flowStep } : {}),
      ...(isInOwnConversation(caller) ? { ownConversation: true } : {}),
    };
    const job = await tasks.enqueue(capability, invocation, caller,
      { priority: caller.channel === "automation" ? "batch" : "interactive", ...(id ? { id, idempotencyKey: id } : {}) });
    // A fresh invocation after a transient error can resume its rollback-safe task with the original key.
    if (id && retryFailed && job.state === "failed") await tasks.retry(job.id);
    return job.id;
  }
  const wrapped = tools.map((tool) => {
    const { definition } = tool;
    if (!headless.has(definition.id)) return tool;
    tasks.define({
      kind: definition.id, queue, maxAttempts: 3, description: definition.description,
      async run({ input, channel, flowStep, ownConversation: inConv }: Invocation, run) {
        const baseCaller: ExecutionContext = { ...run.context, channel, ...(flowStep ? { flowStep } : {}) };
        const caller = inConv ? inQueuedOwnConversation(baseCaller) : baseCaller;
        await privateDiagnostics(run, typeof input.id === "string" ? input.id : undefined, async () => {
          const { refusal } = await registry.check(definition.id, input, caller);
          if (refusal) throw new WorkspaceError(refusal.code, refusal.message);
          const output = await resumeTool({ ...run, context: caller }, documents, collaboration, async () => tool.run(input, caller));
          const file = definition.id === "office.document.create" ? (output as { id: string }).id : String(input.id);
          await run.saveCheckpoint({ stage: "done", file, output } satisfies Checkpoint);
        });
      },
    });
    return {
      ...tool,
      async authorizeResult(input: Record<string, unknown>, context: ExecutionContext, output: unknown) {
        const id = jobId(definition.id, input, context);
        const quickCreate = definition.id === "office.document.create" && input.rows === undefined && !input.text;
        if (id && !quickCreate && !await tasks.ownedTask(id, context, "write")) throw new WorkspaceError("forbidden", "This task belongs to another caller or app grant.");
        await canRead(definition.id === "office.document.create" ? (output as { id: string }).id : String(input.id), context);
      },
      async resumePending(input: Record<string, unknown>, context: ExecutionContext) {
        const id = jobId(definition.id, input, context);
        if (!id || !await tasks.get(id)) return undefined;
        await waitForTask(tasks, id);
        return { output: await result(id, context, "write") };
      },
      async run(input: Record<string, unknown>, context: ExecutionContext) {
        if (definition.id === "office.document.create" && input.rows === undefined && !input.text) return tool.run(input, context);
        const id = await submit(definition.id, input, definition.kind === "query" ? { ...context, idempotencyKey: undefined } : context, true);
        await waitForTask(tasks, id);
        return result(id, context, definition.kind === "command" ? "write" : "read");
      },
    };
  });
  return [...wrapped, {
    definition: officeJobCapabilities.submit,
    resources(given, caller) {
      const tool = headless.get(String(given.capability));
      if (!tool) return [];
      const input = given.input as Record<string, unknown>;
      const acts = selectCapabilityActs(tool.definition.acts, input);
      // The grant covers submission's edit act. The caller needs the access the queued tool actually uses.
      const action = tool.definition.kind === "query" ? "read" : "edit";
      return capabilityActTargets(acts, input).flatMap(({ resource, id }) =>
        resource === FILE_RESOURCE_TYPE && id ? [{ resource: fileRef(caller.workspace, id), action }] : []);
    },
    async resumePending(given, caller) {
      const id = jobId(String(given.capability), given.input as Record<string, unknown>, caller);
      const existing = id && await tasks.ownedTask(id, caller);
      return existing && existing.kind === given.capability ? { output: { id } } : undefined;
    },
    async authorizeResult(_given, caller, output) {
      if (!await tasks.ownedTask((output as { id: string }).id, caller)) throw new WorkspaceError("forbidden", "This task belongs to another caller or app grant.");
    },
    run: async (given, caller) => ({ id: await submit(String(given.capability), given.input as Record<string, unknown>, caller) }),
  }, {
    definition: { ...officeJobCapabilities.result, acts: [{ ...officeJobCapabilities.result.acts[0], target: "id" }] },
    run: async (given, caller) => ({ value: await result(String(given.id), caller) }),
  }];
}
