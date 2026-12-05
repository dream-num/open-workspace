import { minutesDocumentCommand } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallMeetingInfo } from "@open-workspace/server-core/call-agents";
import type { MeetingTranscriptSource } from "@open-workspace/server-core/call-permissions";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Tasks } from "@open-workspace/server-core/tasks";

import { queuedRevision } from "./service.ts";

export const requestKind = "minutes.transcript.follow";
const documentKind = "minutes.summary.file";
interface Source { transcript: string; revision: number }
const documentTask = (workspace: string, summary: string) => `minutes-file:${encodeURIComponent(workspace)}:${summary}`;
const waiting = "The organizer's cited minutes to finish.";

export function automaticMinutes(source: MeetingTranscriptSource, configuration: ConfigurationService, tasks: Tasks, events: Events, registry: CapabilityRegistry, meetingInfo?: () => CallMeetingInfo | undefined) {
  const enabled = async (context: ExecutionContext, transcript: string) => {
    if (await configuration.value<boolean>("minutes.automatic", placesOf(context.workspace))) return true;
    const loaded = await source.read(context, transcript).catch(() => undefined);
    if (!loaded) return false;
    const info = await meetingInfo?.()?.forCall(context.workspace, loaded.call).catch(() => undefined);
    return Boolean(info?.autoCapture?.notes);
  };
  async function eligible(context: ExecutionContext, transcript: string, revision: number) {
    if (!await enabled(context, transcript) || !await source.automatic?.eligible(context, transcript, revision))
      throw new WorkspaceError("forbidden", "Automatic minutes are no longer enabled for this organizer and transcript.");
  }
  source.automatic?.onReady(async (context, transcript, revision) => {
    if (await enabled(context, transcript)) await tasks.enqueue(requestKind, { transcript, revision }, context, {
      idempotencyKey: `minutes-follow:${transcript}:${revision}`, priority: "batch",
    });
  });
  tasks.define({ kind: requestKind, queue: "minutes", description: "Request cited minutes for the organizer's finished transcript.",
    async run({ transcript, revision }: Source, { context, signal }) {
      await eligible(context, transcript, revision);
      const { summary } = await registry.execute("minutes.summary.generate", { transcript, expectedRevision: revision }, context, signal) as { summary: string };
      const id = documentTask(context.workspace, summary);
      await tasks.enqueue(documentKind, { summary, transcript, revision }, context, { id, idempotencyKey: id, priority: "batch", waitingFor: waiting });
      // The draft may already exist, or finish before the waiting task is committed.
      const state = (await tasks.get(summary))?.state;
      if (state === "done" || state === "failed" || state === "cancelled") await tasks.wake(id, waiting);
    } });
  events.subscribe({ name: "minutes.finishedAutomaticSummary", types: ["workspace.task.completed", "workspace.task.failed", "workspace.task.cancelled"],
    wants: async event => (event.data as { kind?: string }).kind === "minutes.summary.process" && !!event.subject && !!await tasks.get(documentTask(event.workspace, event.subject)),
    async handle(event) { if (event.subject) await tasks.wake(documentTask(event.workspace, event.subject), waiting); } });
  tasks.define({ kind: documentKind, queue: "minutes", description: "File the organizer's cited minutes as a private Smart Doc.",
    async run({ summary, transcript, revision }: Source & { summary: string }, { context, signal }) {
      await eligible(context, transcript, revision);
      return fileCitedMinutes(registry, summary, context, signal);
    } });
  return eligible;
}

export async function fileCitedMinutes(registry: CapabilityRegistry, summary: string, context: ExecutionContext, signal: AbortSignal) {
  const draft = await registry.execute("minutes.summary.get", { summary }, context, signal) as { state: string; revision: number };
  if (draft.state !== "ready") return;
  // Replaying a filing task never creates a second file from a later human edit.
  if (draft.revision !== queuedRevision + 1) return { summary };
  const request = { summary, expectedRevision: draft.revision };
  if (registry.definitions().some(def => def.id === minutesDocumentCommand.id)) {
    const { file } = await registry.execute(minutesDocumentCommand.id, request, context, signal) as { file: string };
    return { file };
  }
  return { summary };
}
