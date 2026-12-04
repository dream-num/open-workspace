import type { ExecutionContext } from "@open-workspace/core/context";
import type { CallRecordingStatus, RecordingNotesRequest, RecordingView, Transcript } from "@open-workspace/core/call-artifacts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { finished } from "@open-workspace/core/task";
import type { Calls } from "@open-workspace/server-core/calls";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { RecordingSpeechSource } from "@open-workspace/server-core/call-permissions";
import { fileCitedMinutes } from "./automatic.ts";

const afterRecording = "minutes.recording.follow";
const afterTranscript = "minutes.recording.summarize";
const afterSummary = "minutes.recording.file";
const filing = "The recording to be saved.";
const speech = "The requested transcript to finish.";
const notes = "The requested minutes to finish.";
const taskId = (kind: string, workspace: string, source: string) => `${kind}:${encodeURIComponent(workspace)}:${encodeURIComponent(source)}`;
interface Capture extends RecordingNotesRequest { meeting: string }

/** A person requests notes for one active capture. Every continuation keeps the requester's original grant. */
export function recordingNotes(registry: CapabilityRegistry, tasks: Tasks, events: Events, calls: Calls | undefined, source: RecordingSpeechSource | undefined) {
  const waitsForFiling = source?.automatic?.waitsForFiling;
  async function organizer(ctx: ExecutionContext, meeting: string) {
    const { meeting: record } = await registry.execute("meet.meeting.get", { meeting }, ctx) as { meeting: { host: { id: string } } };
    if (ctx.actor.kind !== "person" || ctx.actor.id !== record.host.id || ctx.role === "guest")
      throw new WorkspaceError("forbidden", "Only the meeting organizer can request private notes for this recording.");
  }
  async function active(ctx: ExecutionContext, { call, recording }: RecordingNotesRequest): Promise<Capture> {
    const room = await calls?.get(ctx, call);
    if (room?.origin.type !== "meet.meeting") throw new WorkspaceError("not_found", "This meeting call is unavailable.");
    await organizer(ctx, room.origin.id);
    const status = await registry.execute("recording.call.get", { call }, ctx) as CallRecordingStatus;
    if (status.recording?.id !== recording || status.recording.state !== "recording")
      throw new WorkspaceError("precondition_failed", "Request notes while this recording is running.");
    return { call, meeting: room.origin.id, recording };
  }
  const read = (ctx: ExecutionContext, recording: string) => registry.execute("recording.recording.get", { recording }, ctx) as Promise<RecordingView>;
  async function afterChild(kind: string, source: string, waitingFor: string, input: object, ctx: ExecutionContext) {
    const id = taskId(kind, ctx.workspace, source);
    await tasks.enqueue(kind, input, ctx, { id, idempotencyKey: id, waitingFor, priority: "batch" });
    const child = await tasks.get(source);
    if (child && finished(child.state)) await tasks.wake(id, waitingFor);
  }
  events.subscribe({ name: "minutes.requestedRecordingSaved", types: [...(waitsForFiling ? ["filed"] : ["ready", "partial"]), "failed", "deleted"].map(state => "recording.recording." + state),
    wants: async event => !!event.subject && !!await tasks.get(taskId(afterRecording, event.workspace, event.subject)),
    async handle(event) { if (event.subject) await tasks.wake(taskId(afterRecording, event.workspace, event.subject), filing); } });
  for (const [sourceKind, follow, waitingFor] of [["transcription.transcript.process", afterTranscript, speech], ["minutes.summary.process", afterSummary, notes]]) {
    events.subscribe({ name: `minutes.afterRequested.${sourceKind}`, types: ["workspace.task.completed", "workspace.task.failed", "workspace.task.cancelled"],
      wants: async event => (event.data as { kind?: string }).kind === sourceKind && !!event.subject && !!await tasks.get(taskId(follow, event.workspace, event.subject)),
      async handle(event) { if (event.subject) await tasks.wake(taskId(follow, event.workspace, event.subject), waitingFor); } });
  }
  tasks.define({ kind: afterRecording, queue: "minutes", description: "Request a transcript of the organizer's selected recording.",
    async run(input: Capture, { context, signal }) {
      await organizer(context, input.meeting);
      const record = await read(context, input.recording);
      if (record.callId !== input.call || record.state !== "ready" || (waitsForFiling && !record.drive)) throw new WorkspaceError("precondition_failed", "The selected recording did not finish with complete audio.");
      const { transcript } = await registry.execute("transcription.transcript.create", { recording: input.recording }, context, signal) as { transcript: string };
      await afterChild(afterTranscript, transcript, speech, { ...input, transcript }, context);
      return { transcript };
    } });
  tasks.define({ kind: afterTranscript, queue: "minutes", description: "Generate cited minutes from the organizer's requested transcript.",
    async run(input: Capture & { transcript: string }, { context, signal, checkpoint, saveCheckpoint }) {
      await organizer(context, input.meeting);
      const revision = typeof checkpoint === "number" ? checkpoint : undefined;
      const heard = await registry.execute("transcription.transcript.get", { transcript: input.transcript, revision }, context, signal) as Transcript;
      if (heard.recordingRef?.id !== input.recording || heard.state !== "ready") throw new WorkspaceError("precondition_failed", "The selected recording's transcript is unavailable.");
      // A retry after a correction must find the first draft, even if the worker died just after creating it.
      if (revision === undefined) await saveCheckpoint(heard.revision);
      const { summary: existing } = await registry.execute("minutes.summary.find", { transcript: heard.id, revision: heard.revision }, context, signal) as { summary?: string };
      const result = existing ? { summary: existing } : await registry.execute("minutes.summary.generate", { transcript: heard.id, expectedRevision: heard.revision }, context, signal) as { summary: string };
      await afterChild(afterSummary, result.summary, notes, { ...input, summary: result.summary }, context);
      return result;
    } });
  tasks.define({ kind: afterSummary, queue: "minutes", description: "Create the organizer's private Smart Doc from their requested notes.",
    async run({ meeting, summary }: Capture & { summary: string }, { context, signal }) {
      await organizer(context, meeting);
      return fileCitedMinutes(registry, summary, context, signal);
    } });
  return { active, async request(ctx: ExecutionContext, input: RecordingNotesRequest) {
    const capture = await active(ctx, input);
    if (!source?.duringCapture) throw new WorkspaceError("not_configured", "The recording service cannot accept live notes requests.");
    return source.duringCapture(ctx.workspace, capture.call, capture.recording, async () => {
      const id = taskId(afterRecording, ctx.workspace, capture.recording);
      const task = await tasks.enqueue(afterRecording, capture, ctx, { id, idempotencyKey: id, waitingFor: filing, priority: "batch" });
      await events.publish(ctx, "minutes.recording.requested", { ...input, task: task.id }, { id: `minutes-request:${task.id}`, subject: input.recording });
      return { task: task.id };
    });
  } };
}
