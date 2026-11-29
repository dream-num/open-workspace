import { randomUUID } from "node:crypto";
import { minutesDocumentCommand, type MeetingSummary, type MinutesDocumentRequest } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { errorCodes, WorkspaceError } from "@open-workspace/core/errors";
import type { MeetingMinutesSource } from "@open-workspace/server-core/call-permissions";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type MinutesDocuments } from "@open-workspace/server-core/documents";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { initialContent } from "./initial-content.ts";
import { waitForTask } from "./queue.ts";

const name = "Meeting minutes";
function paragraphs(summary: MeetingSummary) {
  const lines = [name, `Transcript ${summary.transcriptRef.id}, revision ${summary.sourceRevision}`];
  for (const item of summary.structuredResult) {
    lines.push("", `${item.kind}: ${item.text}`);
    if (item.assigneeId) lines.push("Confirmed owner: " + item.assigneeId);
    if (item.dueDate) lines.push("Confirmed due date: " + item.dueDate);
    for (const cite of item.evidence) lines.push(`${cite.startMs}–${cite.endMs} ms · ${cite.segmentId} · v${cite.transcriptRevision}`);
  }
  return lines.join("\n");
}

export function minutesDocumentTool(files: MinutesDocuments, source: () => MeetingMinutesSource | undefined, registry: CapabilityRegistry, tasks: Tasks, license: string): Capability<MinutesDocumentRequest> {
  const { id } = minutesDocumentCommand;
  async function read(context: ExecutionContext, request: MinutesDocumentRequest) {
    const current = source();
    if (!current) throw new WorkspaceError("unavailable", "Meeting minutes is unavailable.");
    const allowed = await registry.check("office.document.create", { kind: "doc", name }, context);
    if (allowed.refusal) throw new WorkspaceError(allowed.refusal.code, allowed.refusal.message, allowed.refusal);
    const exportable = await registry.check("minutes.summary.export", { summary: request.summary }, context);
    if (exportable.refusal?.code === "not_found") {
      throw new WorkspaceError("not_found", exportable.refusal.message, { ...exportable.refusal, detail: { fields: ["summary"] } });
    }
    if (exportable.refusal) throw new WorkspaceError(exportable.refusal.code, exportable.refusal.message, exportable.refusal);
    return current.read(context, request);
  }
  async function visible(context: ExecutionContext, file?: string) {
    if (!file || (await registry.check("office.doc.read", { id: file }, context)).refusal)
      throw new WorkspaceError("not_found", "The document is unavailable.");
    return { file };
  }
  tasks.define({ kind: id, queue: "office-headless", description: "Create a personal editable document from the authorized minutes revision.",
    async run(input: MinutesDocumentRequest & { channel: ExecutionContext["channel"] }, run) {
      const context = { ...run.context, channel: input.channel }, request = { summary: input.summary, expectedRevision: input.expectedRevision };
      const caller = callerOf(context);
      async function verify() {
        run.signal.throwIfAborted();
        const owned = await tasks.ownedTask(run.task.id, context, "write");
        if (owned?.state !== "running" || owned.kind !== id) throw new WorkspaceError("forbidden", "This document task no longer has the required grant.");
        return read(context, request);
      }
      const draft = await verify();
      const file = { id: randomUUID(), name, kind: "doc" as const };
      const content = await initialContent(license, file, { text: paragraphs(draft) }).catch(() => {
        throw new WorkspaceError("unavailable", "The minutes document could not be prepared.");
      });
      const result = await files.publish(caller, request, { ...file, ...content, preview: "" }, async () => { await verify(); run.signal.throwIfAborted(); });
      return visible(context, result);
    },
  });
  return {
    definition: { ...minutesDocumentCommand, module: "office", version: 1, kind: "command", effect: "write", execution: "inline", openWorld: false, idempotent: true,
      requires: { scopes: ["write"] }, channels: ["http", "mcp", "cli", "automation"],
      acts: [{ act: "create", resource: "drive.file", undo: "drive.file.trash" }, { act: "export", resource: "minutes.summary", target: "summary" }],
      description: "Create an editable private Doc in your My Drive from a ready meeting minutes revision. A repeat returns the accessible original; it never overwrites edits or recreates a deleted document." },
    availability: () => source() ? { state: "ready" } : { state: "not_enabled", reason: "Meeting minutes is unavailable." },
    retainResult: false,
    check: async (request, context) => { await read(context, request); return []; },
    async run({ summary, expectedRevision }, context) {
      const request = { summary, expectedRevision };
      await read(context, request);
      const existing = await files.find(callerOf(context), request);
      if (existing.created) return visible(context, existing.file);
      const task = await tasks.enqueue(id, { ...request, channel: context.channel }, context);
      const ended = await waitForTask(tasks, task.id);
      if (ended.state === "failed") throw new WorkspaceError(errorCodes.find(code => code === ended.error?.code) ?? "unavailable", "The private minutes document could not be created.");
      await read(context, request);
      const current = await files.find(callerOf(context), request);
      return visible(context, current.file);
    },
  };
}
