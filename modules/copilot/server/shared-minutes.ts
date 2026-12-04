import { createHash } from "node:crypto";
import type { MeetingSummary, Transcript } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { subjectOf, type LocalizationResolver } from "@open-workspace/server-core/localization";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { effectiveWorkingHours, nextWorking } from "./hours.ts";
import type { CopilotRepository } from "./repository.ts";
import { QUEUE, type Work } from "./work.ts";

const job = "copilot.meeting.sharedMinutes";

export function sharedMeetingMinutes(options: { work: Work; registry: CapabilityRegistry; repository: CopilotRepository; time: ITimeService; events?: Events; tasks?: Tasks; localize?: LocalizationResolver }) {
  const { work, registry, repository, time, events, tasks } = options;
  if (!tasks || !events) return;
  events.subscribe({ name: "copilot.meeting-minutes-shared", types: ["authorization.access.changed"], async handle(event) {
    const grant = event.data as { type?: string; resource?: string; subject?: { kind?: string; id?: string }; role?: string; removed?: boolean };
    if (event.module !== "authorization" || grant.type !== "minutes.summary" || !grant.resource || event.subject !== grant.resource ||
        grant.removed || !grant.role || grant.subject?.kind !== "user" || !grant.subject.id || grant.subject.id === event.actorid) return;
    const person = grant.subject.id;
    const context: ExecutionContext = { workspace: event.workspace, actor: { kind: "person", id: person, name: person }, channel: "automation", requestId: event.id, scopes: ["read", "write"] };
    if (!await repository.agent(context.workspace, person) || !await work.conversation.active(context)) return;
    await tasks.enqueue(job, { person, summary: grant.resource, sharedAt: Date.parse(event.time) }, context,
      { priority: "batch", idempotencyKey: `minutes-grant:${event.id}` });
  } });
  tasks.define({ kind: job, queue: QUEUE, maxAttempts: 8, description: "Notify one employee privately about minutes explicitly shared with them, using the existing summary and current source permissions.",
    async run(input: { person: string; summary: string; sharedAt: number }, run) {
      const { context } = run, person = context.actor.id;
      if (input.person !== person || !await work.conversation.active(context)) return;
      context.localization ??= await options.localize?.(subjectOf(context));
      const at = epochMilliseconds(time.now());
      const opening = nextWorking(await effectiveWorkingHours(registry, context, at, true), at, time);
      if (opening === undefined) return;
      if (opening > at) throw new RetryLater("Shared minutes wait for the employee's working hours.", opening - at);
      const acting = await work.routineActor(context);
      let recording: string;
      try {
        const source = await registry.execute("minutes.summary.get", { summary: input.summary }, acting) as MeetingSummary;
        if (source.state !== "ready") return;
        const transcript = await registry.execute("transcription.transcript.get", { transcript: source.transcriptRef.id, revision: source.sourceRevision }, acting) as Transcript;
        if (!transcript.recordingRef) return;
        recording = transcript.recordingRef.id;
      } catch (error) {
        if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled", "not_configured", "conflict"].includes(error.code)) return;
        throw error;
      }
      run.signal.throwIfAborted();
      await repository.atomically(async store => {
        const agent = await store.agent(context.workspace, person);
        const state = await store.work(context.workspace, person);
        if (!agent || state?.conversationClearedAt !== undefined && input.sharedAt <= state.conversationClearedAt) return;
        const id = "shared-minutes-" + createHash("sha256").update(input.summary).digest("hex");
        await work.conversation.deliver(store, context, agent, { id, at, kind: "work", minutes: { summary: input.summary, recording } }, "work");
      });
    } });
}
