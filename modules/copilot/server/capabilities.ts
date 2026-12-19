import { namesAgent } from "@open-workspace/core/agent-delegation";
import { createHash } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import { supportsPersonalAgent } from "@open-workspace/core/call";
import type { CallExits } from "@open-workspace/server-core/call-exits";
import type { Calls } from "@open-workspace/server-core/calls";
import { personalAgentSession, requirePrivateChat } from "./conversation.ts";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { usedSkillSchema } from "@open-workspace/core/skills";
import { knowledgePassageSchema } from "@open-workspace/core/knowledge";
import { adminSurfaceContextSchema, CONTEXT_MAX_RESOURCES, contextEnvelopeSchema, type ContextEnvelope } from "@open-workspace/core/surface";
import { INSTRUCTIONS_MAX, chatActions, docActions, mailActions, sheetActions, slideActions, profileItems, promptInputs, runStates, stepOutcomes, type PromptInput, type StartRun } from "@open-workspace/copilot-contracts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { WeekDay } from "@open-workspace/core/localization";
import type { ModelService } from "@open-workspace/server-core/models";
import type { Contexts } from "./context.ts";
import type { Profiles, ProfileChange } from "./profile.ts";
import { identityProposalSchema } from "./setup-conversation.ts";
import { CHAT_USE, type Runs } from "./runs.ts";
import { MAX_ATTACHMENTS } from "./attachments.ts";
import type { RecordedMessage, voiceFiles } from "./voice-messages.ts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ReadAloud } from "./speech.ts";

/*
 * Copilot's capabilities (COP-07, COP-09, COP-12): what the panel does, a program can do, over HTTP, MCP, the command
 * line and flows, by the same implementation. None of them is a tool of Copilot itself: a run is given the other
 * modules' capabilities, never its own.
 */

const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
const all = ["http", "mcp", "cli", "automation"] as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: all, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", channels: all, requires: { scopes: ["write"] } } as const;
const whileRunning = "A run's questions are answered, and a run is steered, by its person while it works; a flow's step does not wait inside another run.";

const id = { type: "string", minLength: 1, maxLength: 100, description: "The run's id, as copilot.run.start answers it." };
const ref: JsonSchema = { type: "object", required: ["workspace", "type", "id"], properties: { workspace: { type: "string" }, type: { type: "string" }, id: { type: "string" } } };
const sourceId = { type: "string", minLength: 1, maxLength: 200 };
const sourceSelection: JsonSchema = {
  type: "array", minItems: 1, maxItems: CONTEXT_MAX_RESOURCES, uniqueItems: true,
  description: "Read only these projects, outside accounts and workspace source types for this private question. Use the exact IDs from automation.connection.operations and knowledge.source.list.",
  items: { oneOf: [
    { type: "object", additionalProperties: false, required: ["kind", "connector", "connection"], properties: { kind: { const: "connection" }, connector: sourceId, connection: sourceId,
      authorization: { ...sourceId, description: "The opaque authorization generation shown when this account was selected. Refuse if it has changed." } } },
    { type: "object", additionalProperties: false, required: ["kind", "type"], properties: { kind: { const: "workspace" }, type: sourceId } },
    { type: "object", additionalProperties: false, required: ["kind", "projectId"], properties: {
      kind: { const: "project" }, projectId: sourceId,
      linkedSince: { type: "integer", minimum: 0, description: "Only include sources linked since this instant in epoch milliseconds." },
      mentions: { type: "array", items: { type: "object", additionalProperties: false, required: ["start", "end"],
        properties: { start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 1 } } } },
    } },
  ] },
};
const sourceCitations: JsonSchema = {
  type: "array", description: "The source records and passages that still support this answer.",
  items: { oneOf: [
    { type: "object", additionalProperties: false, required: ["kind", "connector", "connection", "operation", "label"], properties: {
      kind: { const: "connection" }, connector: sourceId, connection: sourceId, operation: sourceId,
      label: { type: "string" }, recordId: { type: "string" }, href: { type: "string", pattern: "^https://" },
    } },
    { type: "object", additionalProperties: false, required: ["kind", "projectId", "title", "items"], properties: {
      kind: { const: "project" }, projectId: sourceId, title: { type: "string" },
      items: { type: "array", items: { type: "object", additionalProperties: false, required: ["label", "href"],
        properties: { label: { type: "string" }, href: { type: "string", pattern: "^#/" } } } },
    } },
    { type: "object", additionalProperties: false, required: ["kind", "passage"], properties: { kind: { const: "workspace" }, passage: knowledgePassageSchema } },
  ] },
};

const target: JsonSchema = {
  type: "object", required: ["resource"], description: "What the run works on, and the revision of it the run read last.",
  properties: { resource: ref, name: { type: "string" }, revision: { type: "number" } },
};
const step: JsonSchema = {
  type: "object", required: ["call", "capability", "effect", "title", "target", "outcome", "at"],
  properties: {
    call: { type: "string" }, capability: { type: "string" }, effect: { type: "string", enum: ["none", "write", "external", "destructive"] }, title: { type: "string" },
    target: { type: "boolean", description: "Whether the call named the run's target." }, outcome: { type: "string", enum: [...stepOutcomes] },
    outputFile: { type: "string", description: "Drive ID of a file created or exported by this step. Access is checked when opened." },
    reason: { type: "string" }, at: { type: "number" }, endedAt: { type: "number" },
  },
};
/** How a prompt was given, as a caller says it (VOI-020). */
const promptInput: JsonSchema = {
  type: "string", enum: [...promptInputs],
  description: "How the person gave it: text when typed, the default, or voice when it was said and a speech engine wrote it down. A spoken one is treated exactly as a typed one; the conversation only marks it as spoken.",
};
const ask: JsonSchema = {
  type: "object", required: ["id", "call", "capability", "effect", "question"],
  description: "A call the run waits to be allowed: a request for the confirmation of that act, by its id, which its person decides on the request's page (link) or with workspace.request.decide; workspace.request.get says where it stands.",
  properties: { id: { type: "string", description: "The request's id." }, call: { type: "string" }, capability: { type: "string" }, effect: { type: "string" }, question: { type: "string" }, link: { type: "string", description: "The page that decides it, after the origin." },
    input: { description: "What the call would be made with, as the capability takes it." } },
};
/* What a task reads time in and what it found (G8). */
const plainDate: JsonSchema = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "A calendar date, such as 2026-11-30." };
const timeValue: JsonSchema = {
  type: "object", required: ["kind"], description: "A typed value: date (a day, the same everywhere), dateTime (a time on a day in a zone, and its instant in UTC), range (days from start up to end, which is not part of it) or time (a clock time with no day).",
  properties: {
    kind: { type: "string", enum: ["date", "dateTime", "range", "time"] }, date: plainDate, local: { type: "string", description: "A date and a clock time in timeZone, such as 2026-11-30T09:00:00." },
    timeZone: { type: "string" }, instant: { type: "string", description: "The instant in UTC, such as 2026-11-30T14:00:00.000Z." }, start: plainDate, end: plainDate, time: { type: "string" },
  },
};
const frameSource: JsonSchema = { type: "string", enum: ["settings", "task"], description: "settings: the caller's resolved settings; task: what this task named." };
const timeFrame: JsonSchema = {
  type: "object", required: ["now", "timeZone", "today", "week", "language", "formatLocale", "sources", "version"],
  description: "What expressions of time are read in: the clock, the zone, the week rule and the business calendar, each explicit.",
  properties: {
    now: { type: "string", description: "The clock's instant, in UTC." }, timeZone: { type: "string", description: "The IANA zone expressions are read in." }, today: plainDate,
    week: { type: "object", required: ["firstDay", "minimalDays"], properties: { firstDay: { type: "integer", minimum: 1, maximum: 7, description: "The first day of a week: Monday 1 to Sunday 7." }, minimalDays: { type: "integer" } } },
    businessCalendar: { type: "object", required: ["id", "version"], description: "The business calendar working days are counted by, at the version read.", properties: { id: { type: "string" }, version: { type: "integer" }, name: { type: "string" } } },
    language: { type: "string", description: "The language the task answers in." }, formatLocale: { type: "string" },
    sources: { type: "object", required: ["timeZone", "week", "language"], properties: { timeZone: frameSource, week: frameSource, language: frameSource } },
    document: { type: "object", description: "The task's document's own settings: its formulas and dates follow them, whoever reads it.", properties: { id: { type: "string" }, contentLanguage: { type: "string" }, calculationLocale: { type: "string" }, calculationTimeZone: { type: "string" }, dateSystem: { type: ["string", "null"] }, version: { type: "integer" } } },
    version: { type: "string", description: "The configuration, the language packs and the time zone data the frame was worked out with." },
  },
};
const timeMention: JsonSchema = {
  type: "object", required: ["text", "start", "end", "state", "meaning"],
  properties: {
    text: { type: "string", description: "The words as written." }, start: { type: "integer" }, end: { type: "integer" },
    state: { type: "string", enum: ["resolved", "ambiguous", "unresolved", "clarified"], description: "resolved: one value. ambiguous: several readings, asked about. unresolved: needs what the task did not name, such as a business calendar. clarified: the person said which." },
    value: timeValue, meaning: { type: "string", description: "How it was read, in words." },
    candidates: { type: "array", items: { type: "object", required: ["value", "reading"], properties: { value: timeValue, reading: { type: "string" } } } },
    question: { type: "string", description: "What to ask the person." },
  },
};
const runTime: JsonSchema = { type: "object", required: ["frame", "mentions"], properties: { frame: timeFrame, mentions: { type: "array", items: timeMention } } };
const timeAsk = {
  timeZone: { type: "string", minLength: 1, maxLength: 64, description: "An IANA time zone to read times in for this task only, such as Asia/Tokyo. Left out: the caller's own." },
  firstDayOfWeek: { type: "integer", minimum: 1, maximum: 7, description: "The first day of a week for this task only: Monday 1 to Sunday 7. Left out: the caller's format region's." },
  businessCalendar: {
    type: "object", required: ["id"], additionalProperties: false, description: "A business calendar the caller may read, by id, to count working days by; its newest version unless one is named. Left out: working days are not counted.",
    properties: { id: { type: "string", minLength: 1, maxLength: 100 }, version: { type: "integer", minimum: 1 } },
  },
} satisfies Record<string, JsonSchema>;

const runAttachment: JsonSchema = {
  type: "object",
  required: ["id", "name", "kind"],
  additionalProperties: false,
  description: "A Drive file attached to a Copilot turn for on-demand tool reading or vision input.",
  properties: {
    id: { type: "string", description: "The Drive file id of the attachment." },
    name: { type: "string", description: "The display name of the attached file." },
    kind: { type: "string", description: "The Drive file kind, such as doc, smartdoc, sheet, slide, board, base, or upload." },
    mediaType: { type: "string", description: "The MIME media type for uploaded files, such as image/png or application/pdf." },
    size: { type: "number", description: "File size in bytes when known." },
    state: { type: "string", enum: ["ok", "trashed", "deleted", "restricted"], description: "Current availability of the attached file when reading historical turns." },
  },
};

const run: JsonSchema = {
  type: "object", required: ["id", "session", "state", "prompt", "answer", "profileVersion", "provider", "use", "startedAt", "steps"],
  properties: {
    id: { type: "string" }, session: { type: "string", description: "The conversation it belongs to." }, state: { type: "string", enum: [...runStates] },
    sourceSelection, sourceCitations,
    voiceMessage: { type: "boolean", description: "True when the person can replay the original audio." },
    attachments: { type: "array", items: runAttachment, description: "Drive files attached to this turn for on-demand tool reading or vision input." },
    prompt: { type: "string" }, input: { type: "string", enum: ["voice"], description: "voice when the person said the prompt; left out for a typed one." },
    answer: { type: "string", description: "The answer as far as it is written." }, target,
    context: { type: "object", description: "What Copilot saw when the run started.", properties: {
      pinned: { type: "object", required: ["name", "contentRefs"], properties: {
        name: { type: "string" }, contentRefs: (contextEnvelopeSchema.properties as Record<string, JsonSchema>).contentRefs,
        summary: { type: "string", enum: chatActions.filter(action => action !== "draftChatReply") },
      } },
      moduleId: { type: "string" }, surfaceId: { type: "string" }, providerId: { type: "string" }, identityProposal: identityProposalSchema, slideParagraphs: { type: "array", items: { type: "array", items: { type: "string" } } }, sight: { type: "string", enum: ["content", "file", "page"] }, note: { type: "string" }, resources: { type: "array", items: ref } } },
    profileVersion: { type: "string" }, provider: { type: "string" }, use: { type: "string" }, startedAt: { type: "number" }, endedAt: { type: "number" },
    flowDraft: { type: "string", description: "The private Flow draft saved for its owner to preview." },
    error: { type: "string" }, steps: { type: "array", items: step }, ask,
    skills: { type: "array", items: usedSkillSchema, description: "The caller's skills the run was given: named with @ or given, then those whose line fitted." },
    time: { ...runTime, description: "The time the run reads its prompt in, fixed when it started, and the expressions of time in its prompt, worked out. While one is ambiguous or unresolved, the run's calls that change something with a date or a time in them are refused." },
  },
};
const event: JsonSchema = {
  type: "object", required: ["type", "seq", "run", "at"], description: "What the run said while it worked: run.started, text.delta, text.done, tool.started, tool.ended, ask, answered, steered, state or run.finished.",
  properties: { type: { type: "string" }, seq: { type: "integer" }, run: { type: "string" }, at: { type: "number" } },
};
const sessionSummary: JsonSchema = {
  type: "object", required: ["id", "title", "createdAt", "updatedAt", "runs"],
  properties: { id: { type: "string" }, title: { type: "string" }, createdAt: { type: "number" }, updatedAt: { type: "number" }, runs: { type: "integer" } },
};
const item: JsonSchema = {
  type: "object", required: ["source"],
  properties: { value: { type: "string" }, source: { type: "string", enum: ["default", "deployment", "organization", "person"] }, locked: { type: "string", description: "Why the person may not change it." } },
};
const agentProfile: JsonSchema = {
  type: "object", required: ["protocol", "scope", "version", "owner"],
  properties: { protocol: { type: "integer" }, scope: { type: "string" }, version: { type: "string" }, owner: { type: "string" }, ...Object.fromEntries(profileItems.map((name) => [name, { type: "string" }])) },
};
const profileInEffect: JsonSchema = {
  type: "object", required: ["version", "items", "organization", "person"],
  properties: {
    version: { type: "string" }, items: { type: "object", properties: Object.fromEntries(profileItems.map((name) => [name, item])) },
    policy: { type: "object", properties: { text: { type: "string" }, source: { type: "string" } } }, organization: agentProfile, person: agentProfile,
  },
};
const resolved: JsonSchema = {
  type: "object", required: ["contextId", "moduleId", "surfaceId", "providerId", "sight", "resources", "refused", "contentRefs", "note"],
  properties: {
    contextId: { type: "string" }, moduleId: { type: "string" }, surfaceId: { type: "string" }, providerId: { type: "string" },
    sight: { type: "string", enum: ["content", "file", "page"], description: "content: the app said what is selected; file: only which file is open; page: only which app and page." },
    resources: { type: "array", items: { type: "object", required: ["ref", "may"], properties: { ref, name: { type: "string" }, kind: { type: "string" }, revision: { type: "number" }, may: { type: "object", properties: { read: { type: "boolean" }, edit: { type: "boolean" } } } } } },
    refused: { type: "array", items: { type: "object", required: ["ref", "reason"], properties: { ref, reason: { type: "string" } } } },
    selection: { description: "The selection, as the app's provider described it." }, viewState: { description: "What the surface shows, as the provider described it." },
    adminContext: adminSurfaceContextSchema,
    contentRefs: { type: "array", items: { type: "object", properties: { resource: ref, capability: { type: "string" }, input: { type: "object" }, description: { type: "string" } } } },
    note: { type: "string" },
    time: { type: "object", description: "The time a run started now would read its prompt in: the clock, the caller's time zone, week rule and language, and the version of the context they were resolved from." },
  },
};

const readAloudChoice: JsonSchema = {
  type: "object", required: ["readAloud", "may"],
  properties: {
    readAloud: { type: "boolean", description: "Whether each new answer is read aloud to the caller as it arrives." },
    may: { type: "object", required: ["readAloud"], properties: { readAloud: { type: "boolean", description: "False where the organization locked the choice." } } },
  },
};
const ownChoice = "Not a step of flows: whether answers are read aloud is a person's own choice for their ears.";

export interface CapabilityParts { calls?: Calls; media?: Pick<CallExits, "tracks">; runs: Runs; contexts: Contexts; profiles: Profiles; models: ModelService; readAloud: ReadAloud }

export function copilotCapabilities({ calls, media, runs, contexts, profiles, models, readAloud }: CapabilityParts): Capability[] {
  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"], extra: Partial<Capability<Input>> = {}) => ({ definition, run, ...extra }) as Capability;
  // Saved command results can include the task's private prompt, question and answer.
  const authorizeRunResult: NonNullable<Capability<{ id: string }>["authorizeResult"]> = async ({ id }, caller) => { await runs.read(id, caller); };
  // Nothing of a run can be done without the model its organization chose for conversations (AI-03).
  const modelReady = { availability: (context: Parameters<ModelService["available"]>[1]) => models.available(CHAT_USE, context) };
  return [
    define<{ context: ContextEnvelope }>({
      ...query, id: "copilot.context.resolve", acts: [{ act: "read", resource: "copilot.context" }],
      description: "Checks a description of what a person has open, in the workspace's context protocol, as Copilot takes it: keeps the resources the caller may read, with their names and current revisions, says why the others were left out, and says what Copilot sees there: the selection an app described (content), only which file is open (file), or only which app and page (page). It never learns a person's page by itself: the envelope is given.",
      input: { type: "object", required: ["context"], additionalProperties: false, properties: { context: contextEnvelopeSchema } },
      output: resolved,
    }, async ({ context }, call) => ({ ...await contexts.resolve(context, call), time: (await runs.readTime("", {}, call)).frame })),

    define({
      ...query, id: "copilot.profile.read", acts: [{ act: "read", resource: "copilot.profile" }],
      description: "Reads the caller's assistant profile in effect, agent.md: its name, the language it answers in, its style and its instructions, each with where its value comes from (the default, the organization or the person) and whether the organization locked it, the organization's policy above them, and the profile kept at each scope with its version.",
      input: { type: "object", properties: {} },
      output: { type: "object", required: ["profile", "markdown"], properties: { profile: profileInEffect, markdown: { type: "object", properties: { person: { type: "string" }, organization: { type: "string" } } } } },
    }, async (_input, call) => ({ profile: await profiles.inEffect(call), markdown: { person: await profiles.markdown("person", call), organization: await profiles.markdown("organization", call) } })),

    define<ProfileChange>({
      ...command, id: "copilot.profile.update", idempotent: true, channels: ["http", "cli"],
      acts: [{ act: "edit", resource: "copilot.profile" }],
      leftOut: {
        mcp: "An assistant's profile is changed by its person or by the organization's administrators, not by an outside assistant (COP-07): it shapes every later run of theirs.",
        automation: "An assistant's profile is changed by its person or the organization's administrators, not by a flow: it shapes every later run of theirs.",
      },
      description: "Changes the caller's own assistant profile (scope person), or the organization's default for its administrators (scope organization): a whole agent.md, which replaces the profile at that scope, or single items, where null gives an item back to the scope above. Items the organization locked are not taken, and the answer says why with the profile in effect afterwards. A profile grants no access and opens no tool.",
      input: {
        type: "object", required: ["scope"], additionalProperties: false,
        properties: {
          scope: { type: "string", enum: ["person", "organization"] },
          markdown: { type: "string", maxLength: INSTRUCTIONS_MAX + 2000, description: "A whole agent.md: front matter with name, language and style, then the instructions." },
          items: { type: "object", additionalProperties: false, properties: Object.fromEntries(profileItems.map((name) => [name, { type: ["string", "null"] }])) },
        },
      },
      output: {
        type: "object", required: ["profile", "skipped", "problems"],
        properties: {
          profile: profileInEffect, problems: { type: "array", items: { type: "string" } },
          skipped: { type: "array", items: { type: "object", required: ["item", "reason"], properties: { item: { type: "string" }, reason: { type: "string" } } } },
        },
      },
    }, (input, call) => profiles.change(input, call)),

    define<{ text: string; timeZone?: string; firstDayOfWeek?: WeekDay; minimalDaysInFirstWeek?: number; businessCalendar?: { id: string; version?: number } }>({
      ...query, id: "copilot.time.resolve", acts: [{ act: "read", resource: "copilot.context" }],
      description: "Works out what a text says of time, as Copilot reads a prompt: each expression such as tomorrow, next Monday, the end of the month, in 3 working days, or 2026-12-07 at 9:00, in English or Chinese, as a typed value (a date, a time on a day with its instant, or a range of days) under an explicit frame: the server's clock now, the time zone, the week rule and a business calendar, which the answer names with where each came from. Left out, they are the caller's own settings; given, they hold for this answer only and change nothing else. An expression people read two ways, such as next Friday said on a Wednesday, comes with both readings and the question to ask; one that needs a business calendar none was named for says so. Nothing is guessed.",
      input: {
        type: "object", required: ["text"], additionalProperties: false,
        properties: {
          text: { type: "string", minLength: 1, maxLength: 4000, description: "The words to read, such as a prompt." }, ...timeAsk,
          minimalDaysInFirstWeek: { type: "integer", minimum: 1, maximum: 7, description: "How many days the first week of a year needs, for this answer only." },
        },
      },
      output: runTime,
    }, ({ text, ...ask }, call) => runs.readTime(text, ask, call)),

    define<{ call: string; endpoint: string; utterance: string; generation?: number; prompt: string }>({
      ...command, id: "copilot.meeting.ask", idempotent: true, effect: "external", openWorld: true,
      channels: ["http", "cli"], leftOut: { mcp: "A meeting command is spoken by the employee at their connected microphone.", automation: "A flow cannot speak for a meeting participant." },
      acts: [{ act: "run_once", resource: "copilot.run", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Submit one addressed utterance from the employee's active Meet or Chat call endpoint to their private Workspace Agent. Reuse the utterance ID when retrying. The answer and tool approvals stay in their private conversation.",
      input: { type: "object", required: ["call", "endpoint", "utterance", "prompt"], additionalProperties: false, properties: {
        call: { type: "string", minLength: 1, maxLength: 100 }, endpoint: { type: "string", minLength: 1, maxLength: 100 },
        utterance: { type: "string", pattern: "^[A-Za-z0-9_-]{8,100}$" }, generation: { type: "integer", minimum: 0 },
        prompt: { type: "string", minLength: 1, maxLength: 8000 },
      } }, output: run,
    }, async (input, caller) => {
      requirePrivateChat(caller);
      // Only a human participant on their own connected device microphone may ask their private agent (AGH-026, AGH-027, HAT-13, HAT-14).
      if (namesAgent(caller)) throw new WorkspaceError("forbidden", "Only a human participant on their own microphone may invoke copilot.meeting.ask.");
      if (!calls || !media) throw new WorkspaceError("not_enabled", "Meeting calls are not available.");
      const [call, person] = await Promise.all([calls.get(caller, input.call), calls.participant(caller, input.call)]);
      if (!call || !supportsPersonalAgent(call.origin) || call.state !== "active" || person?.admission !== "admitted" ||
          person.kind === "agent" || person.role === "guest" || person.user.id !== caller.actor.id || person.stopped.audio ||
          !person.endpoints.some(endpoint => endpoint.id === input.endpoint && endpoint.clientKind !== "agent" && endpoint.state === "connected" && endpoint.mode === "publish"))
        throw new WorkspaceError("forbidden", "Use your connected microphone in the active meeting.");
      const published = await media.tracks(caller.workspace, call.id);
      if (!published?.ready || published.over || !published.tracks.some(track => track.endpoint === input.endpoint &&
          track.participant === person.id && track.source === "microphone" && !track.paused))
        throw new WorkspaceError("forbidden", "Unmute your meeting microphone before asking your agent.");
      const generation = input.generation ?? 0;
      const key = [caller.workspace, caller.actor.id, input.call, input.endpoint, generation, input.utterance];
      const id = "meeting-" + createHash("sha256").update(JSON.stringify(key)).digest("hex");
      return runs.start({ session: personalAgentSession(caller.actor.id), prompt: input.prompt, input: "voice" }, caller, undefined, undefined, { run: id, generation, callId: call.id, meetingId: call.origin.type === "meet.meeting" ? call.origin.id : undefined });
    }, {
      retainResult: false,
      availability: async (caller) => {
        if (!calls || !media) return { state: "not_enabled", reason: "Meeting calls are not available." };
        const availability = await calls.available?.(caller);
        return availability && availability.state !== "ready" ? availability : modelReady.availability(caller);
      },
    }),

    define<StartRun>({
      ...command, id: "copilot.run.start", idempotent: false, effect: "external", openWorld: true,
      acts: [{ act: "run_once", resource: "copilot.run", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Asks Copilot something, as the caller: the prompt, with what the caller has open in the context protocol when there is something, continuing a conversation when its id is given. Copilot answers with the model the organization chose for conversations and may call the capabilities the caller's assistant may use, each checked as the caller's; calls the agent's rules ask first about wait for a request its person decides on the request's page or with workspace.request.decide, and then run once. A prompt the person said, written down by a speech engine, is sent with input voice: it runs as a typed one does and the conversation shows it as spoken. The caller's skills that are on apply when the prompt names them with @ and their name, or when their line fits what is asked; the run names those it was given. The times the prompt names are worked out when the run starts, in the caller's time zone, week rule and a business calendar unless the task names its own (timeZone, firstDayOfWeek, businessCalendar), and kept with the run as time; while one of them is ambiguous, Copilot asks, and calls that change something with a date or a time in them are refused until the person says which, by copilot.run.steer or in the next turn. Answers at once with the run; follow it with copilot.run.read.",
      input: {
        type: "object", required: ["prompt"], additionalProperties: false,
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 8000 },
          sourceSelection,
          input: promptInput,
          session: { type: "string", maxLength: 100, description: "The conversation to continue, as an earlier run answered. An id the caller has no conversation by starts a new one under it, as an AG-UI thread does; left out, a new conversation starts." },
          context: contextEnvelopeSchema,
          pinContext: { type: "boolean", description: "Keep checked source references with this turn for follow-ups, without saving selections or editor state." },
          slideAction: { type: "string", enum: [...slideActions], description: "Summarize the active slide, or suggest wording for its saved title or selected text box; bulletSlideText words each paragraph of the text box as one short bullet point. Each action reads only its chosen source and offers no editing tool." },
          sheetAction: { type: "string", enum: [...sheetActions], description: "Read only the active worksheet or selected cells. Workbook inventory and changes are excluded." },
          docAction: { type: "string", enum: [...docActions], description: "Summarize a single selected native document in Drive, or summarize or propose wording for the selected range in the editor. Proofread a saved editable passage with proofreadPassage. A completed run returns its proposed replacement, or an empty answer if it suggests no corrections. For referenceDocuments, name the open Docs or Smart Docs file followed by the additional documents, or use drive.documents on drive:selection with 2 to 20 native files and a matching whole office.doc.read reference for each, in order. Only those documents may be read. inlineDocumentSummary proposes a main-body summary at the acknowledged revision, excluding the accepted paragraph. An editor accepts it separately through office.doc.write with summary mode." },
          chatAction: { type: "string", enum: [...chatActions], description: "Read only the selected unencrypted Chat conversation or thread to summarize it or suggest a reply for personal review. summarizeChatWithDocuments includes readable Docs and Smart Docs attached to the selected conversation or thread. summarizeUnreadChat reads only the caller’s unread messages in the chosen Chat Home conversation. No message is posted." },
          mailAction: { type: "string", enum: [...mailActions], description: "Limit this run to reading the selected conversation, or also saving a new reply in its Drafts. Sending and other tools are unavailable." },
          skills: { type: "array", maxItems: 5, uniqueItems: true, items: { type: "string", maxLength: 100 }, description: "Skills of the caller's to apply, by id, as copilot.skill.list answers them; one off or not theirs is left out. A skill named in the prompt with @ and its name is applied too." },
          summarizeAttachment: { type: "boolean", description: "Summarize exactly one attachment using its native reader. Omit context and other shortcuts." },
          attachments: {
            type: "array", maxItems: MAX_ATTACHMENTS, uniqueItems: true,
            items: { type: "string", minLength: 1, maxLength: 100 },
            description: "Drive file ids attached to this turn (at most 10 unique readable, non-protected files). Document, spreadsheet, presentation, board, base, PDF, and text attachments are read on demand by tools; raster images are sent to vision-capable chat models. Cannot be combined with selected sources, app shortcuts, setup help, or mentions.",
          },
          ...timeAsk,
          language: { type: "string", minLength: 2, maxLength: 64, description: "The language Copilot answers this task in, a BCP 47 tag such as de-DE. Left out: the profile's, else the person's message's." },
        },
      },
      output: run,
    }, (input, call) => runs.start(input, call), modelReady),

    define<{ conversation?: string }>({
      // Without a conversation each call begins another, with a folder of its own.
      ...command, id: "copilot.upload.prepare", idempotent: false,
      channels: ["http", "mcp", "cli"],
      leftOut: {
        automation: "Preparing the upload folder of a conversation is for uploading attachments interactively before starting a Copilot turn, not a background flow step.",
      },
      acts: [{ act: "create", resource: "drive.folder" }, { act: "read", resource: "copilot.session", when: "conversation" }],
      description: "Gives the folder of the caller's Drive where files uploaded for a conversation with Copilot are kept, Copilot/<conversation>, making the folders when needed (decision 0093). The files are the caller's own and stay until they delete them, also when the conversation is deleted. The same conversation answers the same folder. For a conversation not begun yet, leave conversation out: the answer names the id to give copilot.run.start as its session, and the folder takes the conversation's title with its first turn. Upload into the folder through Drive, then pass the file ids in copilot.run.start attachments.",
      input: { type: "object", additionalProperties: false, properties: {
        conversation: { type: "string", minLength: 8, maxLength: 100, description: "The conversation, as an earlier run answered it or as copilot.run.start will be given it. Left out: a new one." },
      } },
      output: {
        type: "object", required: ["conversation", "folder"], additionalProperties: false,
        properties: {
          conversation: { type: "string", description: "The conversation's id: the session to give copilot.run.start." },
          folder: { type: "string", description: "The id of the conversation's folder in the caller's Drive." },
        },
      },
    }, ({ conversation }, call) => runs.uploadFolder(conversation, call)),

    define<{ id: string; after?: number }>({
      ...query, id: "copilot.run.read", acts: [{ act: "read", resource: "copilot.run" }],
      description: "Reads one of the caller's runs: its state (running, waiting, done, failed, cancelled), its answer as far as it is written, its target, the calls it made with how each ended, and the question it waits on; with after, also the events it said since that number, while it is kept in this server's memory.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id, after: { type: "integer", minimum: 0, description: "The number of the last event already seen." } } },
      output: { type: "object", required: ["run", "events", "ended"], properties: { run, events: { type: "array", items: event }, ended: { type: "boolean" } } },
    }, async ({ id: runId, after }, call) => {
      const view = await runs.read(runId, call);
      const said = after === undefined ? { events: [], ended: ["done", "failed", "cancelled"].includes(view.state) } : await runs.events(runId, after, call);
      return { run: view, ...said };
    }),

    define<{ id: string; text: string; input?: PromptInput }>({
      ...command, id: "copilot.run.steer", idempotent: false, channels: ["http", "mcp", "cli"], leftOut: { automation: whileRunning },
      acts: [{ act: "edit", resource: "copilot.run" }],
      description: "Tells a run of the caller's something while it works, as a person speaks up while Copilot is busy: it is taken in at the run's next step, without stopping it, whether it was typed or said (input voice). Answers with the run.",
      input: { type: "object", required: ["id", "text"], additionalProperties: false, properties: { id, text: { type: "string", minLength: 1, maxLength: 4000 }, input: promptInput } },
      output: run,
    }, ({ id: runId, text, input }, call) => runs.steer(runId, text, call, input), { authorizeResult: authorizeRunResult }),

    define<{ id: string }>({
      ...command, id: "copilot.run.cancel", acts: [{ act: "cancel", resource: "copilot.run" }], idempotent: true,
      description: "Stops a run of the caller's: the model call and the tool call it is in are let go, a request it waits on is taken back, and what it already did stays done. Answers with the run once it has stopped; a run that has ended is answered as it is.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: run,
    }, ({ id: runId }, call) => runs.cancel(runId, call), { authorizeResult: authorizeRunResult }),

    define<{ id: string }>({
      ...query, id: "copilot.run.speak", openWorld: true,
      acts: [{ act: "read", resource: "copilot.run", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Reads the answer of one of the caller's runs aloud with the speech model the organization chose for Copilot: the answer's text alone, without Markdown's marks and without the calls Copilot made or what they gave back. Answers the audio in base64 with its media type and size, how many characters of the answer it reads, and whether that is all of it, since an organization limits what is read at once. A run that is still working is refused, and so is one without text. Offered only where a speech model serves the use; a page may read with the device's own voice instead, which models.speech.get says.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: {
        type: "object", required: ["run", "audio", "mediaType", "size", "characters", "complete"],
        properties: {
          run: { type: "string" }, audio: { type: "string", description: "The speech, in base64." }, mediaType: { type: "string", description: "Its container, such as audio/mpeg." }, size: { type: "integer" },
          characters: { type: "integer", description: "How many characters of the answer's text are read." }, complete: { type: "boolean", description: "Whether that is the whole answer." },
        },
      },
    }, ({ id: runId }, call, signal) => readAloud.speak(runId, call, signal), { availability: (context) => readAloud.available(context) }),

    define({
      ...query, id: "copilot.speech.get", channels: ["http", "mcp", "cli"], leftOut: { automation: ownChoice },
      acts: [{ act: "read", resource: "copilot.profile" }],
      description: "Reads the caller's choice of having each new answer of Copilot read aloud as it arrives, which is off unless they turned it on, and whether their organization lets them change it. What would read, a speech model or the device's own voice, is models.speech.get with the use copilot.speech.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: readAloudChoice,
    }, (_input, call) => readAloud.choice(call)),

    define<{ readAloud: boolean | null }>({
      ...command, id: "copilot.speech.set", idempotent: true, channels: ["http", "mcp", "cli"], leftOut: { automation: ownChoice },
      acts: [{ act: "edit", resource: "copilot.profile" }],
      description: "Sets the caller's own choice of having each new answer of Copilot read aloud as it arrives: true, false, or null to take the organization's again. Refused where the organization locked the choice. It reads nothing by itself: a page reads the next answer that arrives while its person follows the conversation. Answers what copilot.speech.get would.",
      input: { type: "object", required: ["readAloud"], additionalProperties: false, properties: { readAloud: { type: ["boolean", "null"], description: "null gives the choice back to the organization's." } } },
      output: readAloudChoice,
    }, ({ readAloud: value }, call) => readAloud.choose(value, call)),

    define<{ limit?: number }>({
      ...query, id: "copilot.session.list", acts: [{ act: "read", resource: "copilot.session" }],
      description: "Lists the caller's conversations with Copilot in their organization, the latest first: each with its title, when it started and last changed, and how many turns it has. Conversations older than the organization keeps are gone.",
      input: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 100, description: "At most this many; 30 when left out." } } },
      output: { type: "array", items: sessionSummary },
    }, ({ limit }, call) => runs.sessions(call, limit ?? 30)),

    define<{ id: string; deferSourceAnswers?: boolean }>({
      ...query, id: "copilot.session.read", acts: [{ act: "read", resource: "copilot.session" }],
      description: "Reads one of the caller's conversations with Copilot: its title and each turn in order, with the prompt, the answer, what Copilot saw, the calls it made and how the turn ended.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: {
        id: { type: "string", description: "The conversation's id." },
        deferSourceAnswers: { type: "boolean", description: "Return just the prompt and status for turns with selected sources. Read a visible turn with copilot.run.read for its current answer and citations." },
      } },
      output: { ...sessionSummary, required: [...(sessionSummary.required as string[]), "turns"], properties: { ...(sessionSummary.properties as object), turns: { type: "array", items: run } } },
    }, ({ id: session, deferSourceAnswers }, call) => runs.session(session, call, deferSourceAnswers)),

    define<{ id: string }>({
      ...command, id: "copilot.session.remove", idempotent: true, effect: "destructive",
      acts: [{ act: "delete", resource: "copilot.session" }],
      description: "Deletes one of the caller's conversations with Copilot for good, with its turns; a turn still running is stopped first. What Copilot did in the workspace stays done. Answers whether there was such a conversation.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", description: "The conversation's id." } } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "boolean" } } },
    }, async ({ id: session }, call) => ({ removed: await runs.removeSession(session, call).catch((error: unknown) => { if ((error as { code?: string }).code === "not_found") return false; throw error; }) })),
  ];
}

export function recordedMessageCapabilities(files: ReturnType<typeof voiceFiles>, models: ModelService, registry: CapabilityRegistry, runs: Runs): Capability[] {
  const direct = { channels: ["http", "mcp", "cli"], leftOut: { automation: "Only the employee may send or replay a personal voice message." } } as const;
  const send: Capability<RecordedMessage> = {
    definition: {
      ...command, ...direct, id: "copilot.agent.voice.send", idempotent: true, effect: "external", openWorld: true,
      acts: [{ act: "run_once", resource: "copilot.run", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Send an original voice message to your personal agent. The configured speech model transcribes it and the words start an ordinary agent turn. Reuse the same message id on retries. The original recording and transcript belong to the conversation and are removed with it.",
      input: { type: "object", required: ["id", "session", "mediaType", "audio"], additionalProperties: false, properties: {
        sourceSelection,
        generation: { type: "integer", minimum: 0, description: "The generation from copilot.agent.conversation.get when this note was recorded." },
        id: { type: "string", pattern: "^[A-Za-z0-9_-]{8,100}$" }, session: { type: "string" }, mediaType: { type: "string", enum: ["audio/wav"] },
        audio: { type: "string", description: "Base64 of the original mono 16 kHz 16-bit PCM WAV with a 44-byte header." },
        language: { type: "string", maxLength: 48 },
      } }, output: run,
    },
    retainResult: false,
    run: (input, context) => files.send(input, context, registry, models, runs),
  };
  const get: Capability<{ run: string }> = {
    definition: {
      ...query, ...direct, id: "copilot.agent.voice.get", acts: [{ act: "read", resource: "copilot.run" }],
      description: "Replay the original voice message from a turn of your private agent conversation. Returns the original WAV recording.",
      input: { type: "object", required: ["run"], additionalProperties: false, properties: { run: id } },
      output: { type: "object", required: ["mediaType", "audio"], properties: { mediaType: { type: "string" }, audio: { type: "string" } } },
    }, run: ({ run }, context) => files.get(run, context),
  };
  return [send, get] as Capability[];
}
