import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import { usedSkillSchema } from "@open-workspace/core/skills";
import { contextEnvelopeSchema, type ContextEnvelope } from "@open-workspace/core/surface";
import { INSTRUCTIONS_MAX, profileItems, promptInputs, runStates, stepOutcomes, type PromptInput } from "@open-workspace/copilot-contracts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";
import type { Contexts } from "./context.ts";
import type { Profiles, ProfileChange } from "./profile.ts";
import { CHAT_USE, type Runs } from "./runs.ts";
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
const target: JsonSchema = {
  type: "object", required: ["resource"], description: "What the run works on, and the revision of it the run read last.",
  properties: { resource: ref, name: { type: "string" }, revision: { type: "number" } },
};
const step: JsonSchema = {
  type: "object", required: ["call", "capability", "effect", "title", "target", "outcome", "at"],
  properties: {
    call: { type: "string" }, capability: { type: "string" }, effect: { type: "string", enum: ["none", "write", "external", "destructive"] }, title: { type: "string" },
    target: { type: "boolean", description: "Whether the call named the run's target." }, outcome: { type: "string", enum: [...stepOutcomes] },
    reason: { type: "string" }, at: { type: "number" }, endedAt: { type: "number" },
  },
};
/** How a prompt was given, as a caller says it (VOI-020). */
const promptInput: JsonSchema = {
  type: "string", enum: [...promptInputs],
  description: "How the person gave it: text when typed, the default, or voice when it was said and a speech engine wrote it down. A spoken one is treated exactly as a typed one; the conversation only marks it as spoken.",
};
const ask: JsonSchema = {
  type: "object", required: ["id", "call", "capability", "effect", "question"], description: "A call the run waits to be allowed: answer it with copilot.run.answer.",
  properties: { id: { type: "string" }, call: { type: "string" }, capability: { type: "string" }, effect: { type: "string" }, question: { type: "string" } },
};
const run: JsonSchema = {
  type: "object", required: ["id", "session", "state", "prompt", "answer", "profileVersion", "provider", "use", "startedAt", "steps"],
  properties: {
    id: { type: "string" }, session: { type: "string", description: "The conversation it belongs to." }, state: { type: "string", enum: [...runStates] },
    prompt: { type: "string" }, input: { type: "string", enum: ["voice"], description: "voice when the person said the prompt; left out for a typed one." },
    answer: { type: "string", description: "The answer as far as it is written." }, target,
    context: { type: "object", description: "What Copilot saw when the run started.", properties: { moduleId: { type: "string" }, surfaceId: { type: "string" }, providerId: { type: "string" }, sight: { type: "string", enum: ["content", "file", "page"] }, note: { type: "string" }, resources: { type: "array", items: ref } } },
    profileVersion: { type: "string" }, provider: { type: "string" }, use: { type: "string" }, startedAt: { type: "number" }, endedAt: { type: "number" },
    error: { type: "string" }, steps: { type: "array", items: step }, ask,
    skills: { type: "array", items: usedSkillSchema, description: "The caller's skills the run was given: named with @ or given, then those whose line fitted." },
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
    contentRefs: { type: "array", items: { type: "object", properties: { resource: ref, capability: { type: "string" }, input: { type: "object" }, description: { type: "string" } } } },
    note: { type: "string" },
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

export interface CapabilityParts { runs: Runs; contexts: Contexts; profiles: Profiles; models: ModelService; readAloud: ReadAloud }

export function copilotCapabilities({ runs, contexts, profiles, models, readAloud }: CapabilityParts): Capability[] {
  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"], extra: Partial<Capability<Input>> = {}) => ({ definition, run, ...extra }) as Capability;
  // Nothing of a run can be done without the model its organization chose for conversations (AI-03).
  const modelReady = { availability: (context: Parameters<ModelService["available"]>[1]) => models.available(CHAT_USE, context) };
  return [
    define<{ context: ContextEnvelope }>({
      ...query, id: "copilot.context.resolve",
      description: "Checks a description of what a person has open, in the workspace's context protocol, as Copilot takes it: keeps the resources the caller may read, with their names and current revisions, says why the others were left out, and says what Copilot sees there: the selection an app described (content), only which file is open (file), or only which app and page (page). It never learns a person's page by itself: the envelope is given.",
      input: { type: "object", required: ["context"], additionalProperties: false, properties: { context: contextEnvelopeSchema } },
      output: resolved,
    }, ({ context }, call) => contexts.resolve(context, call)),

    define({
      ...query, id: "copilot.profile.read",
      description: "Reads the caller's assistant profile in effect, agent.md: its name, the language it answers in, its style and its instructions, each with where its value comes from (the default, the organization or the person) and whether the organization locked it, the organization's policy above them, and the profile kept at each scope with its version.",
      input: { type: "object", properties: {} },
      output: { type: "object", required: ["profile", "markdown"], properties: { profile: profileInEffect, markdown: { type: "object", properties: { person: { type: "string" }, organization: { type: "string" } } } } },
    }, async (_input, call) => ({ profile: await profiles.inEffect(call), markdown: { person: await profiles.markdown("person", call), organization: await profiles.markdown("organization", call) } })),

    define<ProfileChange>({
      ...command, id: "copilot.profile.update", idempotent: true, channels: ["http", "cli"],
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

    define<{ prompt: string; input?: PromptInput; session?: string; context?: ContextEnvelope; skills?: string[] }>({
      ...command, id: "copilot.run.start", idempotent: false, effect: "external", openWorld: true,
      description: "Asks Copilot something, as the caller: the prompt, with what the caller has open in the context protocol when there is something, continuing a conversation when its id is given. Copilot answers with the model the organization chose for conversations and may call the capabilities the caller's assistant may use, each checked as the caller's; calls that leave the workspace or cannot be undone wait for copilot.run.answer. A prompt the person said, written down by a speech engine, is sent with input voice: it runs as a typed one does and the conversation shows it as spoken. The caller's skills that are on apply when the prompt names them with @ and their name, or when their line fits what is asked; the run names those it was given. Answers at once with the run; follow it with copilot.run.read.",
      input: {
        type: "object", required: ["prompt"], additionalProperties: false,
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 8000 },
          input: promptInput,
          session: { type: "string", maxLength: 100, description: "The conversation to continue, as an earlier run answered. An id the caller has no conversation by starts a new one under it, as an AG-UI thread does; left out, a new conversation starts." },
          context: contextEnvelopeSchema,
          skills: { type: "array", maxItems: 5, uniqueItems: true, items: { type: "string", maxLength: 100 }, description: "Skills of the caller's to apply, by id, as copilot.skill.list answers them; one off or not theirs is left out. A skill named in the prompt with @ and its name is applied too." },
        },
      },
      output: run,
    }, (input, call) => runs.start(input, call), modelReady),

    define<{ id: string; after?: number }>({
      ...query, id: "copilot.run.read",
      description: "Reads one of the caller's runs: its state (running, waiting, done, failed, cancelled), its answer as far as it is written, its target, the calls it made with how each ended, and the question it waits on; with after, also the events it said since that number, while it is kept in this server's memory.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id, after: { type: "integer", minimum: 0, description: "The number of the last event already seen." } } },
      output: { type: "object", required: ["run", "events", "ended"], properties: { run, events: { type: "array", items: event }, ended: { type: "boolean" } } },
    }, async ({ id: runId, after }, call) => {
      const view = await runs.read(runId, call);
      const said = after === undefined ? { events: [], ended: ["done", "failed", "cancelled"].includes(view.state) } : await runs.events(runId, after, call);
      return { run: view, ...said };
    }),

    define<{ id: string; ask: string; allow: boolean }>({
      ...command, id: "copilot.run.answer", idempotent: false, channels: ["http", "mcp", "cli"], leftOut: { automation: whileRunning },
      description: "Answers the question a run of the caller's waits on: whether Copilot may make the call it asked about, one that leaves the workspace or cannot be undone. Declined, the call is not made and Copilot is told not to try it again. Answers with the run.",
      input: { type: "object", required: ["id", "ask", "allow"], additionalProperties: false, properties: { id, ask: { type: "string", description: "The question's id, from the run's ask." }, allow: { type: "boolean" } } },
      output: run,
    }, ({ id: runId, ask: question, allow }, call) => runs.answer(runId, question, allow, call)),

    define<{ id: string; text: string; input?: PromptInput }>({
      ...command, id: "copilot.run.steer", idempotent: false, channels: ["http", "mcp", "cli"], leftOut: { automation: whileRunning },
      description: "Tells a run of the caller's something while it works, as a person speaks up while Copilot is busy: it is taken in at the run's next step, without stopping it, whether it was typed or said (input voice). Answers with the run.",
      input: { type: "object", required: ["id", "text"], additionalProperties: false, properties: { id, text: { type: "string", minLength: 1, maxLength: 4000 }, input: promptInput } },
      output: run,
    }, ({ id: runId, text, input }, call) => runs.steer(runId, text, call, input)),

    define<{ id: string }>({
      ...command, id: "copilot.run.cancel", idempotent: true,
      description: "Stops a run of the caller's: the model call and the tool call it is in are let go, a question it waits on is declined, and what it already did stays done. Answers with the run once it has stopped; a run that has ended is answered as it is.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: run,
    }, ({ id: runId }, call) => runs.cancel(runId, call)),

    define<{ id: string }>({
      ...query, id: "copilot.run.speak", openWorld: true,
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
      description: "Reads the caller's choice of having each new answer of Copilot read aloud as it arrives, which is off unless they turned it on, and whether their organization lets them change it. What would read, a speech model or the device's own voice, is models.speech.get with the use copilot.speech.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: readAloudChoice,
    }, (_input, call) => readAloud.choice(call)),

    define<{ readAloud: boolean | null }>({
      ...command, id: "copilot.speech.set", idempotent: true, channels: ["http", "mcp", "cli"], leftOut: { automation: ownChoice },
      description: "Sets the caller's own choice of having each new answer of Copilot read aloud as it arrives: true, false, or null to take the organization's again. Refused where the organization locked the choice. It reads nothing by itself: a page reads the next answer that arrives while its person follows the conversation. Answers what copilot.speech.get would.",
      input: { type: "object", required: ["readAloud"], additionalProperties: false, properties: { readAloud: { type: ["boolean", "null"], description: "null gives the choice back to the organization's." } } },
      output: readAloudChoice,
    }, ({ readAloud: value }, call) => readAloud.choose(value, call)),

    define<{ limit?: number }>({
      ...query, id: "copilot.session.list",
      description: "Lists the caller's conversations with Copilot in their organization, the latest first: each with its title, when it started and last changed, and how many turns it has. Conversations older than the organization keeps are gone.",
      input: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 100, description: "At most this many; 30 when left out." } } },
      output: { type: "array", items: sessionSummary },
    }, ({ limit }, call) => runs.sessions(call, limit ?? 30)),

    define<{ id: string }>({
      ...query, id: "copilot.session.read",
      description: "Reads one of the caller's conversations with Copilot: its title and each turn in order, with the prompt, the answer, what Copilot saw, the calls it made and how the turn ended.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", description: "The conversation's id." } } },
      output: { ...sessionSummary, required: [...(sessionSummary.required as string[]), "turns"], properties: { ...(sessionSummary.properties as object), turns: { type: "array", items: run } } },
    }, ({ id: session }, call) => runs.session(session, call)),

    define<{ id: string }>({
      ...command, id: "copilot.session.remove", idempotent: true, effect: "destructive",
      description: "Deletes one of the caller's conversations with Copilot for good, with its turns; a turn still running is stopped first. What Copilot did in the workspace stays done. Answers whether there was such a conversation.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", description: "The conversation's id." } } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "boolean" } } },
    }, async ({ id: session }, call) => ({ removed: await runs.removeSession(session, call).catch((error: unknown) => { if ((error as { code?: string }).code === "not_found") return false; throw error; }) })),
  ];
}
