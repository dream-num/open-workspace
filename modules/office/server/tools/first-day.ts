import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExecutionContext } from "@open-workspace/core/context";
import { errorCodes, WorkspaceError } from "@open-workspace/core/errors";
import { firstDaySampleCapabilities, setupCapabilities, type FirstDaySamples, type SetupView } from "@open-workspace/core/setup";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type FirstDayFiles } from "@open-workspace/server-core/documents";
import type { Setup } from "@open-workspace/server-core/setup";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { checklistRows } from "./checklist-rows.ts";
import { initialContent } from "./initial-content.ts";
import { waitForTask } from "./queue.ts";

const guideText = [
  "# Getting started", "Your files are in My Drive. Open a document to edit it, or choose New to make another file.",
  "Open your Setup checklist sample in Sheets to see which setup steps were left for later. You can return to Setup in Admin to complete a step.",
].join("\n");

export function firstDayTools({ files, registry, tasks, license, setup, reopen }: { files: FirstDayFiles; registry: CapabilityRegistry; tasks: Tasks; license: string; setup(): Setup | undefined;
  reopen?: (context: ExecutionContext) => Promise<string | undefined> }): Capability[] {
  const { get, ensure } = firstDaySampleCapabilities;
  const readRows = async (context: ExecutionContext) => checklistRows(await registry.execute(setupCapabilities.get.id, {}, context) as SetupView);
  const read = async (context: ExecutionContext) => {
    const state = await files.get(callerOf(context));
    if (state.state === "active") {
      for (const purpose of ["guide", "checklist"] as const) {
        const id = state[purpose];
        if (id && (await registry.check("drive.file.read", { id }, context)).refusal) delete state[purpose];
      }
    }
    if (state.state === "active" && state.checklist && !reopen) state.checklistUpdates = "snapshot";
    return state;
  };
  const checkCreate = async (context: ExecutionContext) => {
    const { refusal } = await registry.check("office.document.create", { kind: "doc", name: "Getting started (sample)" }, context);
    if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
  };
  tasks.define({
    kind: ensure.id, queue: "office-headless", maxAttempts: 2, description: ensure.description,
    async run(input: { channel: ExecutionContext["channel"] }, run) {
      const context = { ...run.context, channel: input.channel };
      if ((await files.get(callerOf(context))).state !== "new") return;
      await checkCreate(context);
      const rows = await readRows(context);
      const guide = { id: randomUUID(), kind: "doc" as const, name: "Getting started (sample)" };
      const checklist = { id: randomUUID(), kind: "sheet" as const, name: "Setup checklist (sample)" };
      const guideContent = await initialContent(license, guide, { text: guideText });
      const sheetContent = await initialContent(license, checklist, { rows, firstDayChecklist: true });
      const source = setup();
      if (!source) throw new WorkspaceError("unavailable", "The setup checklist is unavailable.");
      await files.publish(callerOf(context), { guide: { ...guide, ...guideContent }, checklist: { ...checklist, ...sheetContent } }, async () => {
        const current = await source.checklist(context, async caller => {
          const { refusal } = await registry.check(setupCapabilities.get.id, {}, caller);
          if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
          await checkCreate(caller);
        });
        if (!isDeepStrictEqual(rows, checklistRows(current))) throw new WorkspaceError("conflict", "Setup changed while the sample files were being prepared. Try again.");
        run.signal.throwIfAborted();
      });
    },
  });
  return [{
    definition: get,
    run: (_input, context) => read(context),
  }, {
    definition: ensure,
    async authorizeResult(_input, context, result) {
      if (!isDeepStrictEqual(result, await read(context))) throw new WorkspaceError("conflict", "The sample files changed. Read the current sample set.");
    },
    async run(_input, context): Promise<FirstDaySamples> {
      const current = await read(context);
      if (current.state !== "new") {
        const task = current.state === "active" && current.checklist && await reopen?.(context);
        if (!task) return current;
        const ended = await waitForTask(tasks, task);
        if (ended.state !== "done") throw new WorkspaceError("unavailable", "The checklist could not be refreshed. Open Setup again.");
        return read(context);
      }
      if (context.actor.kind !== "person" || context.setup) throw new WorkspaceError("forbidden", "Sign in as the workspace administrator to create personal first-day samples.");
      await checkCreate(context);
      await readRows(context);
      const task = await tasks.enqueue(ensure.id, { channel: context.channel }, context);
      const ended = await waitForTask(tasks, task.id);
      if (ended.state === "failed") throw new WorkspaceError(errorCodes.find(code => code === ended.error?.code) ?? "unavailable", ended.error?.message ?? "The sample files could not be created.");
      const published = await read(context);
      if (ended.state !== "done" || published.state === "new") throw new WorkspaceError("unavailable", "The sample files have not been published. Try again.");
      return published;
    },
  }];
}
