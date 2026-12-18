import { createHash, randomUUID } from "node:crypto";
import { CONVERSATION, chatRoute } from "@open-workspace/chat-contracts";
import type { Availability, CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition, EventEnvelope } from "@open-workspace/core/event";
import type { LocalizationContext } from "@open-workspace/core/localization";
import type { ITimeService } from "@open-workspace/intl/time";
import { carryAppointment } from "@open-workspace/server-core/agent-delegations";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { DocumentReview } from "@open-workspace/server-core/document-review";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { ChatRepository, StoredSpaceAgent } from "./repository.ts";
import type { Chat } from "./service.ts";
import type { SpaceAgents } from "./space-agent.ts";

/*
 * A space's decision log (CA5; requirements-agent-host, AGH-243, AGH-227; the owner's answers of 2026-12-04, items 10
 * and 12). The agent keeps a document of the space in Drive and adds each decision a thread's conclusion names, with
 * its date, who decided and its thread. It is the agent's act `chat.agent.decision`, the role's alone, which managed
 * mode's rules make a proposal to the managers by default (AGH-227): it starts on "ask" and a manager may set it to
 * "free". Chat queues it as a task, so a proposal waits for its decision and goes on once approved.
 *
 * - The log is an Office document its person owns, made the first time as the agent and posted in the space as a card
 *   that shares it with the conversation as "can edit" (people edit it, AGH-243): the agent grants a file to the
 *   conversation only by posting its card (items 10 and 12). Whoever joins later can open it; whoever leaves cannot.
 * - Each decision is appended at the end, through Office's own `office.doc.write`, as the agent: what a person wrote
 *   or changed in the log is never overwritten (RTC-047). Where the log's owner asked that agent changes be reviewed,
 *   Office keeps the addition in the agent's worktree (AGP-050), and Chat records that it did.
 * - The decision's words are what every member may read, made by the conclusion (summaries.ts).
 */

export const DECISION_TASK = "chat.agent.decision.due";
export interface DecisionTask { conversation: string; thread: string; decision: string; by?: string }

const phrases = {
  en: {
    title: (space: string) => `Decision log · ${space}`,
    card: "The decision log of this space: each decision with its date, who decided and its thread. Members can edit it.",
    entry: (date: string, decision: string, by: string | undefined, link: string) => `${date} · ${decision}${by ? ` · Decided by ${by}` : ""} · ${link}`,
  },
  zh: {
    title: (space: string) => `决定记录 · ${space}`,
    card: "本聊天室的决定记录：每项决定的日期、决定人及其讨论串。成员可以编辑。",
    entry: (date: string, decision: string, by: string | undefined, link: string) => `${date} · ${decision}${by ? ` · 决定人：${by}` : ""} · ${link}`,
  },
};
const phrasesFor = (locale: string | undefined) => locale?.toLowerCase().startsWith("zh") ? phrases.zh : phrases.en;

export interface DecisionLogDeps {
  chat: Pick<Chat, "rolesOf">;
  repository: ChatRepository;
  agents: Pick<SpaceAgents, "posting" | "post" | "underAppointment">;
  registry(): CapabilityRegistry | undefined;
  documents?: Pick<Documents, "find">;
  review?(): DocumentReview | undefined;
  time: ITimeService;
  localization?(workspace: string): Promise<Pick<LocalizationContext, "uiLocale" | "timeZone">>;
  schedule(kind: string, task: object, runAfter: number, key: string, workspace: string): Promise<void>;
  events?: Events;
  log?(error: unknown): void;
  now?: () => number;
}

type Appointed = StoredSpaceAgent & Required<Pick<StoredSpaceAgent, "agent" | "delegation" | "appointedBy">>;

export function decisionLog(deps: DecisionLogDeps) {
  const { repository, events } = deps;
  const now = deps.now ?? Date.now;

  async function localized(workspace: string) {
    return await deps.localization?.(workspace).catch(() => undefined) ?? { uiLocale: "en-US", timeZone: "UTC" };
  }

  /** A thread's conclusion named a decision: the agent is to add it to the log, once per thread. */
  async function decided(workspace: string, conversation: string, thread: string, decision: string, by?: string) {
    const task: DecisionTask = { conversation, thread, decision: decision.slice(0, 1000), ...(by ? { by: by.slice(0, 200) } : {}) };
    await deps.schedule(DECISION_TASK, task, now(), `chat-decision:${workspace}:${conversation}:${thread}`, workspace);
  }

  /** The decision's task is due: the agent adds it under its appointment; a proposal waits for its decision. */
  async function due(workspace: string, task: DecisionTask, cause: Pick<EventEnvelope, "id" | "correlationid">) {
    const record = await repository.spaceAgent(workspace, task.conversation);
    if (!record?.duties.includes("summaries")) return { added: false, reason: "duty" };
    if ((await repository.decisions(workspace, task.conversation)).some((entry) => entry.thread === task.thread)) return { added: false, reason: "logged" };
    const registry = deps.registry();
    const acting = await deps.agents.underAppointment(workspace, task.conversation, cause);
    if (!registry || !acting) return { added: false, reason: "appointment" };
    return { added: true, result: await registry.execute("chat.agent.decision", { ...task }, acting.context) };
  }

  /** A call of another module's capability in the agent's run: built field by field, with the appointment's mark. */
  function callIn(context: ExecutionContext): ExecutionContext {
    return carryAppointment(context, {
      workspace: context.workspace, ...(context.role ? { role: context.role } : {}), actor: context.actor, scopes: context.scopes, channel: "automation",
      requestId: randomUUID(), ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.causationId ? { causationId: context.causationId } : {}),
    });
  }

  async function add(input: Record<string, unknown>, context: ExecutionContext) {
    const { workspace } = context;
    const id = String(input.conversation);
    const thread = String(input.thread);
    const decision = String(input.decision).trim();
    const by = typeof input.by === "string" && input.by.trim() ? input.by.trim() : undefined;
    if (!decision) throw new WorkspaceError("invalid_input", "Name the decision to add.");
    const under = await deps.agents.posting(context, id, "chat.agent.decision");
    if (!under) throw new WorkspaceError("forbidden", "Only the agent appointed to this space adds to its decision log, under its appointment.");
    // A proposal until a manager sets it to be done (AGH-227). The pipeline does not yet ask the appointments (AX1), so
    // Chat fails closed here: only an act the delegation lists as free runs, and a proposal waits for that.
    if (under.ruling !== "free") {
      throw new WorkspaceError("forbidden", "Adding to the decision log is a proposal to this space's managers until one of them sets it to be done.");
    }
    const record = under.record as Appointed;
    if (!record.duties.includes("summaries")) throw new WorkspaceError("precondition_failed", "This space's agent does not make summaries.");
    const space = await repository.conversation(workspace, id);
    const root = await repository.message(workspace, thread);
    if (!space || space.kind !== "space" || space.encrypted || space.deletedAt) throw new WorkspaceError("precondition_failed", "Only a space that is not encrypted has a decision log.");
    if (!root || root.conversation !== id || root.thread) throw new WorkspaceError("not_found", "There is no such thread.");
    const kept = (await repository.decisions(workspace, id)).find((entry) => entry.thread === thread);
    if (kept) return { conversation: id, thread, file: kept.file, ...(kept.worktree ? { worktree: true as const } : {}) };
    const registry = deps.registry();
    if (!registry) throw new WorkspaceError("unavailable", "The decision log needs the capabilities of Office, which this server cannot reach.");
    if (record.agent.kind !== "personal") throw new WorkspaceError("forbidden", "A space agent has no personal Drive for a decision log.");
    const person = record.agent.person ?? record.appointedBy;
    const role = (await deps.chat.rolesOf(workspace, [person])).get(person);
    if (!role) throw new WorkspaceError("forbidden", "The agent's person is no longer a member of the organization.");
    const owner: ExecutionContext = { workspace, role, actor: { id: person, name: person, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID() };
    const { uiLocale, timeZone } = await localized(workspace);
    const words = phrasesFor(uiLocale);

    // The log, made the first time and posted as a card that shares it with the conversation (items 10 and 12).
    let file = record.decisionLog?.file;
    let card: string | undefined;
    if (!file || (deps.documents && !await deps.documents.find(callerOf(owner), file).catch(() => undefined))) {
      const made = await registry.execute("office.document.create", { kind: "doc", name: words.title(space.name).slice(0, 200) }, callIn(context)) as { id: string };
      file = made.id;
      const posted = await deps.agents.post(context, { conversation: id, text: words.card, files: [file], share: "editor", id: "agent-decision-log-" + createHash("sha256").update(file).digest("hex").slice(0, 40) }, under);
      card = posted.id;
      const at = now();
      await repository.atomically(workspace, async (store) => {
        const current = await store.spaceAgent(workspace, id);
        if (current) await store.putSpaceAgent({ ...current, decisionLog: { file: file!, message: card!, at }, revision: current.revision + 1, changedAt: at });
      });
    }

    // Appended at the end, as the agent: what people wrote stays (RTC-047); with review on it goes to a worktree (AGP-050).
    const date = deps.time.toLocal(new Date(now()).toISOString(), timeZone).slice(0, 10);
    const line = words.entry(date, decision.replace(/\s+/g, " "), by, "#" + chatRoute({ conversation: id, thread }));
    const call = callIn(context);
    await registry.execute("office.doc.write", { id: file, text: line, mode: "append" }, call);
    const worktree = Boolean(await deps.review?.()?.holds(call, file).catch(() => false));
    const at = now();
    await repository.putDecision({ workspace, conversation: id, thread, file, text: decision, ...(by ? { by } : {}), ...(worktree ? { worktree: true as const } : {}), at });
    await events?.publish(context, "chat.decision.logged", { conversation: id, thread, file, ...(worktree ? { worktree: true } : {}) }, { subject: id });
    return { conversation: id, thread, file, ...(card ? { message: card } : {}), ...(worktree ? { worktree: true as const } : {}) };
  }

  const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object" as const, additionalProperties: false, required, properties });
  const definition = {
    id: "chat.agent.decision", module: "chat", version: 1, kind: "command", effect: "write", idempotent: true, execution: "inline", openWorld: false,
    channels: ["automation"], requires: { scopes: ["write"] },
    leftOut: Object.fromEntries((["http", "mcp", "cli"] as const).map((channel) => [channel, "Only the agent appointed to a space adds to its decision log, from a thread's conclusion. People edit the log itself in Docs, and read it from its card in the space."])),
    acts: [{ act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"] }, { act: "create", resource: "drive.file" }, { act: "edit", resource: "drive.file" }],
    description: "Adds a decision to a space's decision log as its appointed agent: the date, the decision, who decided and its thread, appended at the end of the log so that what people wrote stays, or into the agent's worktree where the log's owner asked for review. The first time it makes the log in Drive and posts it as a card that shares it with the space's members as editors. A proposal to the space's managers unless they set it to be done. Only the agent's own run calls it.",
    input: object({ conversation: { type: "string", minLength: 1 }, thread: { type: "string", minLength: 1, description: "The thread the decision was made in, by its root." },
      decision: { type: "string", minLength: 1, maxLength: 1000 }, by: { type: "string", maxLength: 200, description: "Who decided, as the thread names them." } }, ["conversation", "thread", "decision"]),
    output: object({ conversation: { type: "string" }, thread: { type: "string" }, file: { type: "string", description: "The decision log's document." },
      message: { type: "string", description: "The card the log was posted as, the first time." }, worktree: { const: true, description: "The addition waits in a worktree for review." } }, ["conversation", "thread", "file"]),
  } satisfies CapabilityDefinition;

  function capability(availability: (context: ExecutionContext) => Promise<Availability>): Capability<Record<string, unknown>> {
    return { definition, availability, run: add };
  }
  return { capability, decided, due };
}

export const decisionEvents: EventDefinition[] = [{
  type: "chat.decision.logged", version: 1, resource: CONVERSATION,
  description: "A space's agent added a decision to the space's decision log, or to its worktree of the log where review is on.",
  data: { type: "object", required: ["conversation", "thread", "file"], properties: {
    conversation: { type: "string", description: "The space's conversation id." }, thread: { type: "string", description: "The thread the decision was made in." },
    file: { type: "string", description: "The decision log's document." }, worktree: { type: "boolean", description: "The addition waits in a worktree for review." },
  } },
}];
