import { translateSettings } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileRef } from "@open-workspace/core/files";
import { confirmedSpeechType, expertiseSetting, speakerRelation } from "@open-workspace/core/knowledge";
import { callerOf, DOCUMENTS, MINUTES_DOCUMENTS } from "@open-workspace/server-core/documents";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { minutesDocumentCommand, proposeMinutesTodos, recordingNotesCommand, summarySchema, type MinutesDocumentRequest, type RecordingNotesRequest } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { PeopleSearchResult } from "@open-workspace/core/people";
import { CALL_AGENDA_NOTES, CALL_MEETING_INFO, CALL_OPEN_QUESTIONS } from "@open-workspace/server-core/call-agents";
import { ARTIFACT_PERMISSIONS, MEETING_MINUTES_SOURCE, MEETING_TODOS, MEETING_TRANSCRIPT_SOURCE, RECORDING_SPEECH_SOURCE } from "@open-workspace/server-core/call-permissions";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { CALLS } from "@open-workspace/server-core/calls";
import { recordingNotes } from "./recording-notes.ts";
import { automaticMinutes, requestKind } from "./automatic.ts";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { minutesPassages } from "./knowledge.ts";
import { meetingActionEvidence } from "./knowledge-actions.ts";
import { EVENTS } from "@open-workspace/server-core/events";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import featuresZhCN from "./features.zh-CN.ts";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { TASKS } from "@open-workspace/server-core/tasks";
import { AI_FEEDBACK_PORT } from "@open-workspace/server-core/ai-feedback";
import { DECISION_SOURCE_PORT } from "@open-workspace/server-core/decisions";
import { MEETING_SUMMARIES } from "./repository.ts";
import { kind, meetingMinutes, use } from "./service.ts";
import { actionProposals } from "./action-todos.ts";
import settingsZhCN from "./settings.zh-CN.ts";

const id = { type: "string", minLength: 1, maxLength: 256 } as const;
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object" as const, properties, required, additionalProperties: false });
const common = { module: "minutes", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", idempotent: true } as const;
const read = { ...common, requires: { scopes: ["read"] }, kind: "query", openWorld: false, effect: "none" } as const;

export const minutes: ServerModule = {
  manifest: { id: "minutes", version: "0.1.0", platform: PLATFORM_API, requires: [CAPABILITIES, CONFIGURATION, MEETING_TRANSCRIPT_SOURCE, ARTIFACT_PERMISSIONS, MEETING_SUMMARIES, MODELS, EVENTS, TASKS], optional: [PASSAGE_SOURCES, CALLS, RECORDING_SPEECH_SOURCE, REGION_POLICY, MINUTES_DOCUMENTS, MEMBERSHIPS, NOTIFICATIONS, MEETING_TODOS, DOCUMENTS, AUTHORIZATION, { ...CALL_AGENDA_NOTES, lookup: "on-use" }, { ...CALL_OPEN_QUESTIONS, lookup: "on-use" }, { ...CALL_MEETING_INFO, lookup: "on-use" }, { ...AI_FEEDBACK_PORT, lookup: "on-use" }, { ...DECISION_SOURCE_PORT, lookup: "on-use" }], provides: [MEETING_MINUTES_SOURCE],
    configuration: translateSettings([{ key: "minutes.automatic", type: "boolean", version: 1, effect: "live", scopes: ["organization"], default: false,
      label: "Automatically take meeting notes", description: "When an organizer's automatic meeting transcript finishes, generate cited minutes and save them as a private Smart Doc when Office is installed. Requires automatic transcription and a configured minutes model." }], { "zh-CN": settingsZhCN }),
    knowledge: { bindings: [{ type: "Document", resource: "minutes.summary", events: ["minutes.summary.ready", "minutes.summary.edited"] }],
      types: [{ id: confirmedSpeechType, description: "A statement cited in meeting minutes with a human-confirmed transcript speaker." }],
      relations: [{ id: speakerRelation, description: "The person was confirmed as the speaker of the cited meeting statement.", from: ["Person"], to: [confirmedSpeechType] }] },
    models: [{ id: use, label: "Meeting minutes", kind: "chat", description: "Draft minutes from authorized transcript passages with evidence.", needs: ["structured-output"], sends: ["recordings"], priority: "batch", roleFallback: true }],
    aiFeatures: translateFeatures([{ id: "minutes.meetings", name: "Meeting minutes", description: "Draft cited minutes on request or when the organization enables notes for a meeting organizer’s automatic transcript.", uses: [use], runs: "itself" }], { "zh-CN": featuresZhCN }),
    events: [{ type: "minutes.actions.available", version: 1, resource: "minutes.summary", description: "A minutes revision contains new or edited action items for an authorized personal flow.", data: object({ summary: id, revision: { type: "integer", minimum: 1 } }) },
      { type: "minutes.recording.requested", version: 1, resource: "recording.recording", description: "The organizer requested private notes for one active recording.", data: object({ recording: id, call: id, task: id }) }, ...["ready", "requested", "edited"].map(state => ({ type: "minutes.summary." + state, version: 1, description: state === "ready" ? "A private meeting summary is ready to read." : state === "edited" ? "A caller edited one point in the private minutes." : "A person requested private meeting minutes.",
      resource: "minutes.summary", data: object({ summary: id, revision: { type: "integer", minimum: 1 }, ...(state === "ready" && { recording: id }) }, ["summary", "revision"]) }))] ,
    resourceRoles: [
      { resourceKind: "minutes.summary", label: "Meeting minutes", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
    ],
    attentionKinds: [
      {
        id: "minutes.summary.ready",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Never P0; informational notice that private meeting minutes finished generating.",
        description: "Cited meeting minutes are ready to review for the meeting organizer.",
      },
    ] },
  start(server, services) {
    const tasks = services.get(TASKS), models = services.get(MODELS), registry = services.get(CAPABILITIES);
    const permissions = services.get(ARTIFACT_PERMISSIONS);
    tasks.defineQueue({ name: "minutes", concurrency: 2, timeoutMs: 10 * 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 50, organizationShare: 1, breaker: { failures: 5, cooldownMs: 60_000 } });
    const reader = services.get(MEETING_TRANSCRIPT_SOURCE);
    const members = services.find(MEMBERSHIPS);
    if (members) services.find(PASSAGE_SOURCES)?.register("minutes.summary", minutesPassages(services.get(MEETING_SUMMARIES), reader, permissions, members, tasks,
      workspace => server.isOn(workspace, { fresh: true }), registry, workspace => services.get(CONFIGURATION).value<boolean>(expertiseSetting, { organization: workspace }),
      meetingActionEvidence(registry, services.find(DOCUMENTS), services.find(AUTHORIZATION))));
    const eligible = automaticMinutes(reader, services.get(CONFIGURATION), tasks, services.get(EVENTS), registry, () => services.find(CALL_MEETING_INFO));
    const liveNotes = recordingNotes(registry, tasks, services.get(EVENTS), services.find(CALLS), services.find(RECORDING_SPEECH_SOURCE));
    const requestNotes: Capability<Pick<RecordingNotesRequest, "call" | "recording">> = {
      definition: { ...common, ...recordingNotesCommand, requires: { scopes: ["write"] }, kind: "command", effect: "write", openWorld: true,
        acts: [{ act: "create", resource: "recording.recording", target: "recording", reaches: ["outside"] }],
        description: "Request private cited notes for this meeting organizer from an existing, active recording. The organization's speech and text models process the saved recording after capture finishes. The request also creates a private Smart Doc where Office is installed. Repeating it keeps the same task." },
      retainResult: false,
      async availability(ctx) {
        if (!services.find(RECORDING_SPEECH_SOURCE)?.duringCapture) return { state: "not_configured", reason: "The recording service cannot accept live notes requests." };
        const speech = await models.available("transcription.speech", ctx, "durable-task");
        return speech.state === "ready" ? models.available(use, ctx, "durable-task") : speech;
      },
      check: async (input, ctx) => { await liveNotes.active(ctx, input); return []; }, run: (input, ctx) => liveNotes.request(ctx, input),
    };
    const meetingTasks = () => services.find(MEETING_TODOS);
    const service = meetingMinutes(services.get(MEETING_SUMMARIES), reader, permissions, tasks, services.get(EVENTS), models, services.find(REGION_POLICY), services.find(MEMBERSHIPS), async context =>
      await meetingTasks()?.enabled(context) && registry.definitions().some(definition => definition.id === "organization.people.search")
        ? async (caller, query) => {
          try { return await registry.execute("organization.people.search", { query, kinds: ["person"], limit: 50 }, caller) as PeopleSearchResult; }
          catch (error) {
            if (error instanceof WorkspaceError && ["forbidden", "not_enabled", "not_configured", "not_found"].includes(error.code)) return { results: [], more: false };
            throw error;
          }
        }
        : undefined, () => services.find(CALL_AGENDA_NOTES), () => services.find(CALL_OPEN_QUESTIONS), () => services.find(AI_FEEDBACK_PORT), () => services.find(DECISION_SOURCE_PORT));
    services.provide(MEETING_MINUTES_SOURCE, { async withOrganizerExport(context, summary, expectedRevision, deliver) {
      if (!await server.isOn(context.workspace, { fresh: true })) throw new WorkspaceError("not_enabled", "Meeting minutes are turned off.");
      return services.get(MEETING_SUMMARIES).editAtomically(async () => {
        await permissions.artifact(context, { workspace: context.workspace, type: "minutes.summary", id: summary }, "minutes.export");
        const checked = await service.get(context, summary);
        if (checked.state !== "ready" || checked.revision !== expectedRevision) throw new WorkspaceError("conflict", "Review the current minutes revision before sending.");
        const { transcript } = await reader.read(context, checked.transcriptRef.id, checked.sourceRevision);
        const organizer = transcript.recordingRef
          ? await services.find(RECORDING_SPEECH_SOURCE)?.organizer?.(context, transcript.recordingRef.id)
          : transcript.liveSource?.owner;
        if (organizer !== context.actor.id) throw new WorkspaceError("forbidden", "Only the current meeting organizer may distribute these highlights.");
        return deliver();
      });
    }, async checkRead(context, id) {
      if (!await server.isOn(context.workspace)) throw new WorkspaceError("not_enabled", "Meeting minutes are turned off.");
      if (context.delegation || context.actor.agent) {
        const { refusal } = await registry.check("minutes.summary.get", { summary: id }, context);
        if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
      }
      await service.get(context, id);
    }, async currentAction(context, summary, item) {
      if (context.delegation || context.actor.agent) {
        const { refusal } = await registry.check("minutes.summary.get", { summary }, context);
        if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
      }
      return (await actions(context, { summary })).find(action => action.id === item);
    }, async read(context, { summary, expectedRevision }, automatic) {
      if (automatic) {
        const row = await services.get(MEETING_SUMMARIES).get(context.workspace, summary);
        if (!row || row.owner !== context.actor.id) throw new WorkspaceError("not_found", "These minutes are unavailable.");
        await eligible(context, row.transcriptRef.id, row.sourceRevision);
      }
      const draft = await service.exportText(context, summary);
      if (draft.revision !== expectedRevision) throw new WorkspaceError("conflict", "Reopen the current minutes before creating a document.");
      return draft.markdown;
    }, async describe(workspace, summary) {
      if (!await server.isOn(workspace, { fresh: true })) return undefined;
      const row = await services.get(MEETING_SUMMARIES).get(workspace, summary);
      if (!row || row.state !== "ready") return undefined;
      const [existing, enriched] = await Promise.all([
        services.find(MINUTES_DOCUMENTS)?.find({ workspace, user: row.owner }, { summary, expectedRevision: row.revision }).catch(() => undefined),
        service.enrich(workspace, row.call, row.structuredResult),
      ]);
      const summaryView = { id: row.id, transcriptRef: row.transcriptRef, sourceRevision: row.sourceRevision, state: row.state, revision: row.revision, ...enriched };
      return {
        call: row.call, owner: row.owner, revision: row.revision, items: enriched.structuredResult,
        actions: actionProposals(summaryView),
        ...(existing?.file ? { document: existing.file } : {}),
        ...(enriched.parkedItems ? { parkedItems: enriched.parkedItems } : {}),
        ...(enriched.openQuestions ? { openQuestions: enriched.openQuestions } : {}),
      };
    } });
    async function actions(context: ExecutionContext, { summary, expectedRevision }: { summary: string; expectedRevision?: number }) {
      if (!await server.isOn(context.workspace, { fresh: true })) throw new WorkspaceError("not_enabled", "Meeting minutes are turned off.");
      await permissions.artifact(context, { workspace: context.workspace, type: "minutes.summary", id: summary }, "minutes.export");
      const minutes = await service.get(context, summary);
      if (minutes.state !== "ready" || expectedRevision !== undefined && minutes.revision !== expectedRevision) throw new WorkspaceError("conflict", "Reopen the current minutes before proposing tasks.");
      const { transcript } = await reader.read(context, minutes.transcriptRef.id);
      if (transcript.revision !== minutes.sourceRevision) throw new WorkspaceError("conflict", "Generate minutes from the latest transcript before proposing tasks.");
      const organizer = transcript.recordingRef
        ? await services.find(RECORDING_SPEECH_SOURCE)?.organizer?.(context, transcript.recordingRef.id)
        : transcript.liveSource?.owner;
      if (context.actor.kind !== "person" || organizer !== context.actor.id) throw new WorkspaceError("forbidden", "Only the organizer of this meeting can propose its actions to employees.");
      return actionProposals(minutes);
    }
    const propose: Capability<MinutesDocumentRequest> = {
      definition: { ...common, ...proposeMinutesTodos, requires: { scopes: ["read", "write"] }, kind: "command", effect: "write", openWorld: false,
        acts: [{ act: "export", resource: "minutes.summary", target: "summary" }, { act: "create", resource: "todos.todo", reaches: ["people"] }],
        description: "Propose each action in the current meeting minutes once, as its organizer. A named active employee gets a pending task; uncertain assignments go to the organizer. Employees confirm, edit, transfer or dismiss the proposals. The minutes themselves keep their existing access." },
      retainResult: false,
      availability: async context => await meetingTasks()?.enabled(context) ? { state: "ready" } : { state: "not_configured", reason: "Enable Tasks to propose meeting actions." },
      async check(input, context) {
        try { await actions(context, input); }
        catch (error) {
          if (error instanceof WorkspaceError && error.code === "not_found") throw new WorkspaceError(error.code, error.message, { ...error.toBody(), detail: { fields: ["summary"] } });
          throw error;
        }
        return [];
      },
      async run(input, context) {
        const todos = meetingTasks();
        if (!todos) throw new WorkspaceError("not_configured", "Install Tasks to propose meeting actions.");
        const count = await todos.propose(context, input.summary, () => actions(context, input));
        return { summary: input.summary, revision: input.expectedRevision, actions: count };
      },
    };
    const native = services.find(MINUTES_DOCUMENTS);
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("minutes", { "en-US": { "minutes.notify.ready": "Your meeting minutes are ready" }, "zh-CN": { "minutes.notify.ready": "你的会议纪要已准备好" } });
    const notify: Capability<{ summary: string; expectedRevision: number; document?: string }> = {
      definition: { ...common, id: "minutes.summary.notify", kind: "command", effect: "external", openWorld: true, requires: { scopes: ["read", "write"] },
        acts: [{ act: "notify", resource: "minutes.summary", target: "summary", reaches: ["people"] }, { act: "read", resource: "drive.file", target: "document", when: "document" }],
        description: "Notify yourself once about your finished private minutes. The optional document must be the personal Doc created from this exact revision. No meeting text is sent.",
        input: object({ summary: id, expectedRevision: { type: "integer", minimum: 1 }, document: id }, ["summary", "expectedRevision"]), output: object({ summary: id }) },
      availability: () => notifications ? { state: "ready" } : { state: "not_configured", reason: "Install Notifications to receive a meeting-minutes notification." },
      retainResult: false,
      async run({ summary, expectedRevision, document }, context) {
        if (!notifications) throw new WorkspaceError("not_configured", "Notifications is not installed.");
        return services.get(MEETING_SUMMARIES).editAtomically(async store => {
          const row = await store.get(context.workspace, summary);
          if (!row || row.owner !== context.actor.id) throw new WorkspaceError("not_found", "These minutes are not available.");
          const checked = await service.get(context, summary);
          if (checked.state !== "ready" || checked.revision !== expectedRevision) throw new WorkspaceError("conflict", "Reopen the finished minutes before requesting a notification.");
          if (document) {
            const link = await native?.find(callerOf(context), { summary, expectedRevision });
            if (link?.file !== document) throw new WorkspaceError("not_found", "The personal document for these minutes is unavailable.");
            const { refusal } = await registry.check("office.doc.read", { id: document }, context);
            if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
          }
          await notifications.notify(context, { recipients: [row.owner], includeActor: true, app: "minutes", category: "minutes",
            key: `minutes:${summary}:${expectedRevision}:ready`, title: { id: "minutes.notify.ready" }, resource: { type: "minutes.summary", id: summary },
            ...(document && { link: `/#/file/${encodeURIComponent(document)}` }) });
          return { summary };
        });
      },
    };
    tasks.define({ kind, queue: "minutes", description: "Draft private, cited meeting minutes from an authorized transcript revision.", run: ({ summary, automatic }: { summary: string; automatic?: boolean }, run) => service.process(summary, run, automatic ? eligible : undefined) });
    const generate: Capability<{ transcript: string; expectedRevision?: number }> = {
      definition: { ...common, id: "minutes.summary.generate", requires: { scopes: ["write"] }, kind: "command", effect: "write", openWorld: true,
        acts: [{ act: "create", resource: "transcription.transcript", target: "transcript", reaches: ["outside"] }],
        description: "Generate private meeting minutes from a finished transcript you may derive from; the workspace's model receives its passages and IDs, without audio. Topic, decision, disagreement and action drafts cite the source revision and times. Repeating a request returns the same minutes.",
        input: object({ transcript: id, expectedRevision: { type: "integer", minimum: 1 } }, ["transcript"]), output: object({ summary: id }) },
      retainResult: false, availability: ctx => models.available(use, ctx),
      check: async ({ transcript }, ctx) => { await service.authorizeGeneration(ctx, transcript); return []; }, async run({ transcript, expectedRevision }, ctx) {
        const parent = ctx.taskId && await tasks.ownedTask(ctx.taskId, ctx, "write");
        return service.generate(ctx, transcript, expectedRevision, !!parent && parent.kind === requestKind && parent.state === "running");
      },
    };
    const share: Capability<{ summary: string; expectedRevision: number; user: string; shared: boolean }> = {
      definition: { ...common, id: "minutes.summary.share", channels: ["http", "cli"], kind: "command", effect: "write", requires: { scopes: ["write"] }, openWorld: false,
        leftOut: { mcp: "People choose who may see a recording and its meeting notes.", automation: "A flow cannot grant access to meeting evidence." },
        acts: [{ act: "share", resource: "minutes.summary", target: "summary", reaches: ["people"] }],
        description: "Give one employee direct viewer access to these minutes, their full source transcript and recording, or remove their direct viewer grants on all three. Existing higher roles are preserved.",
        input: object({ summary: id, expectedRevision: { type: "integer", minimum: 1 }, user: id, shared: { type: "boolean" } }), output: object({ summary: id }) },
      async check({ summary }, ctx) {
        if (!permissions.shareEvidence) throw new WorkspaceError("not_configured", "Meeting evidence sharing is unavailable.");
        await permissions.shareEvidence(ctx, summary);
        return [];
      },
      async run({ summary, expectedRevision, user, shared }, ctx) {
        const row = await services.get(MEETING_SUMMARIES).get(ctx.workspace, summary);
        if (!row || !permissions.shareEvidence) throw new WorkspaceError("not_found", "These minutes are unavailable.");
        if (row.state !== "ready" || row.revision !== expectedRevision) throw new WorkspaceError("conflict", "Open the current finished minutes before changing access.");
        await permissions.shareEvidence(ctx, summary, { user, shared, expectedRevision });
        return { summary };
      },
    };
    const get: Capability<{ summary: string }> = {
      definition: { ...read, id: "minutes.summary.get", acts: [{ act: "read", resource: "minutes.summary", target: "summary" }],
        description: "Read a meeting summary you may open, while you can still read the originating transcript and recording. Each recorded item cites its supporting passages and recording times.",
        input: object({ summary: id }), output: summarySchema },
      async run({ summary }, ctx) {
        const result = await service.get(ctx, summary);
        if (result.state !== "ready") return result;
        const current = { summary, expectedRevision: result.revision, item: 0, text: "Check permission" };
        const [edit, download] = await Promise.all([registry.check("minutes.summary.edit", current, ctx), registry.check("minutes.summary.export", { summary }, ctx)]);
        const you = { edit: result.structuredResult.length > 0 && !edit.refusal, export: !download.refusal };
        if (permissions.shareEvidence && !edit.refusal && !(await registry.check(share.definition.id, { summary, expectedRevision: result.revision, user: ctx.actor.id, shared: true }, ctx)).refusal)
          Object.assign(you, { shareEvidence: true });
        const todos = meetingTasks();
        const actions = todos && actionProposals(result);
        if (todos && actions?.length) {
          const visible = await todos.visible(ctx, actions.map(action => action.id));
          result.structuredResult = result.structuredResult.slice();
          for (const action of actions) if (visible.has(action.id)) result.structuredResult[action.item] = { ...result.structuredResult[action.item], todo: action.id };
          if (!download.refusal && !(await registry.check(proposeMinutesTodos.id, { summary, expectedRevision: result.revision }, ctx)).refusal)
            Object.assign(you, { proposeTodos: true });
        }
        if (!native || !registry.definitions().some(definition => definition.id === minutesDocumentCommand.id)) return { ...result, you };
        const request = { summary, expectedRevision: result.revision };
        const linked = await native.find(callerOf(ctx), request);
        if (linked.file) {
          const access = await registry.check("office.doc.read", { id: linked.file }, ctx);
          return access.refusal ? { ...result, you } : { ...result, documentRef: fileRef(ctx.workspace, linked.file), you };
        }
        if (linked.created || download.refusal) return { ...result, you };
        const available = await registry.check(minutesDocumentCommand.id, request, ctx);
        return { ...result, you: { ...you, createDocument: !available.refusal } };
      },
    };
    const edit: Capability<{ summary: string; expectedRevision: number; item: number; text: string; assigneeId?: string | null; dueDate?: string | null }> = {
      definition: { ...common, id: "minutes.summary.edit", requires: { scopes: ["write"] }, kind: "command", effect: "write", openWorld: false,
        acts: [{ act: "edit", resource: "minutes.summary", target: "summary" }],
        description: "Edit one point in private meeting minutes at the stated revision, keeping its original citations. For an action, set an organization member as its owner or a calendar date as its deadline. Omit a field to keep it, or pass null to clear it. This edits only the minutes. The item index starts at zero. Read the current revision again after a conflict.",
        input: object({ summary: id, expectedRevision: { type: "integer", minimum: 1 }, item: { type: "integer", minimum: 0 }, text: { type: "string", minLength: 1 },
          assigneeId: { anyOf: [id, { type: "null" }] }, dueDate: { anyOf: [{ type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, { type: "null" }] } }, ["summary", "expectedRevision", "item", "text"]),
        output: object({ summary: id, revision: { type: "integer", minimum: 1 } }) },
      check: async ({ summary }, ctx) => { await permissions.artifact(ctx, { workspace: ctx.workspace, type: "minutes.summary", id: summary }, "minutes.edit"); return []; },
      retainResult: false, run: ({ summary, expectedRevision, item, text, assigneeId, dueDate }, ctx) => service.edit(ctx, summary, expectedRevision, item, text, { assigneeId, dueDate }),
    };
    const exportText: Capability<{ summary: string }> = {
      definition: { ...read, id: "minutes.summary.export", acts: [{ act: "export", resource: "minutes.summary", target: "summary" }],
        description: "Export the current authorized minutes as Markdown, including the cited transcript revision and exact recording times. Requires export permission on these minutes and current access to their transcript and recording.",
        input: object({ summary: id }), output: object({ markdown: { type: "string" }, revision: { type: "integer", minimum: 1 } }) },
      check: async ({ summary }, ctx) => { await permissions.artifact(ctx, { workspace: ctx.workspace, type: "minutes.summary", id: summary }, "minutes.export"); return []; },
      run: ({ summary }, ctx) => service.exportText(ctx, summary),
    };
    const find: Capability<{ transcript: string; revision?: number }> = {
      definition: { ...read, id: "minutes.summary.find", acts: [{ act: "read", resource: "transcription.transcript", target: "transcript" }],
        description: "Find your private minutes or the organizer’s minutes shared with you for a readable transcript revision, defaulting to the latest. Only the current revision can generate a new draft.", input: object({ transcript: id, revision: { type: "integer", minimum: 1 } }, ["transcript"]), output: object({ summary: id, canGenerate: { type: "boolean" } }, []) },
      async run({ transcript, revision }, ctx) {
        const found = await service.find(ctx, transcript, revision, {
          organizer: async recording => services.find(RECORDING_SPEECH_SOURCE)?.organizer?.(ctx, recording),
          async check(summary) {
            if ((await registry.check("minutes.summary.get", { summary }, ctx)).refusal) return false;
            try { await service.get(ctx, summary); return true; }
            catch (error) {
              if (error instanceof WorkspaceError && ["not_found", "forbidden", "not_enabled"].includes(error.code)) return false;
              throw error;
            }
          },
        });
        if (found.summary) return { summary: found.summary };
        if (found.historical) return { canGenerate: false };
        const allowed = await registry.check("minutes.summary.generate", { transcript }, ctx);
        return { canGenerate: !allowed.refusal };
      },
    };
    return { capabilities: [requestNotes, generate, get, find, edit, exportText, notify, propose, share], status: () => ({ citations: true }) };
  },
};
