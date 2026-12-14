import { randomUUID } from "node:crypto";
import {
  appointmentBindingKey, appointmentOf, delegationInForce, delegationRules, namesAgent, roleActRuling,
  type AgentDelegation, type AppointmentBinding, type DelegationEnd,
} from "@open-workspace/core/agent-delegation";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { grantEnd, type GrantDuration } from "@open-workspace/core/grant";
import { administers } from "@open-workspace/core/organization";
import { MANAGED_DEFAULTS } from "@open-workspace/core/space-agent";
import { CHAT_SPACE_TODOS_USE, extractDeterministicCommitment } from "@open-workspace/core/space-todos";
import type { PlainDate } from "@open-workspace/core/localization";
import { appointmentMark, type AgentDelegations, type DelegationPlaceRules, type HostAct, type HostActs } from "@open-workspace/server-core/agent-delegations";
import { agentLabel, type AgentAccount, type AgentAccounts } from "@open-workspace/server-core/agents";
import type { ModelService } from "@open-workspace/server-core/models";
import type { SpaceAgentRuns, SpaceAgentWake } from "@open-workspace/server-core/space-agents";

/*
 * Stand-ins for what the space agent is built against (CA1): the keeper of appointments, which the identity module
 * provides (AX1), the accounts of people's agents, and the module that runs an agent. Each does what its port says and
 * nothing more, in memory, so that Chat's part is proved by itself: who may appoint, what the space is told, what
 * ends an appointment, and that a post is the agent's only under its appointment.
 */

export function standInHostActs(): HostActs {
  const acts: HostAct[] = [];
  return {
    register(act) { if (!acts.some((entry) => entry.role === act.role && entry.capability === act.capability)) acts.push(act); },
    of: (role) => acts.filter((act) => act.role === role),
    act: (capability) => acts.filter((act) => act.capability === capability),
  };
}

/** The organization's rule for grants, Identity's settings, which a space's appointment follows (AGP-032). */
export interface StandInGrants { maximum?: GrantDuration; untilRevoked?: boolean }

/**
 * The keeper of appointments as its port describes it (platform/server-core/src/agent-delegations.ts). With `later`,
 * an end is told to the listeners only after the call that made it has answered, as a machine other than the one that
 * ended it hears of it by its event: a place's module that waits on `onEnd` within its own call is caught.
 */
export function standInDelegations(options: { now?: () => number; hostActs?: HostActs; grants?: (workspace: string) => Promise<StandInGrants>; later?: boolean } = {}) {
  const now = options.now ?? Date.now;
  /**
   * Until when an appointment lasts, as Identity's keeper holds it (the lead, 2026-12-04): counted from when it is
   * made or renewed, at most the organization's longest grant; no end is until revoked where the organization allows
   * that, and the space's 90 days elsewhere.
   */
  async function endOf(workspace: string, from: number, asked: number | null | undefined) {
    const grants = await options.grants?.(workspace) ?? {};
    const longest = grantEnd(grants.maximum ?? "P90D", () => from) ?? Infinity;
    if (asked === undefined || asked === null) return grants.untilRevoked ? undefined : Math.min(from + MANAGED_DEFAULTS.appointmentDays * 86_400_000, longest);
    return Math.min(asked, longest);
  }
  const hostActs = options.hostActs ?? standInHostActs();
  const kept = new Map<string, AgentDelegation>();
  const bindings = new Map<string, string>();
  const rules = new Map<string, DelegationPlaceRules>();
  const listeners = new Set<(delegation: AgentDelegation) => void>();
  const live = (delegation: AgentDelegation) => delegationInForce(delegation, now());
  const at = (workspace: string, place: AgentDelegation["place"]) =>
    [...kept.values()].filter((entry) => entry.workspace === workspace && entry.place.type === place.type && entry.place.id === place.id && live(entry));
  function finish(delegation: AgentDelegation, reason: DelegationEnd, by?: string) {
    if (delegation.endedAt !== undefined) return delegation;
    const ended: AgentDelegation = { ...delegation, endedAt: now(), ended: reason, ...(by ? { endedBy: by } : {}), revision: delegation.revision + 1 };
    kept.set(ended.id, ended);
    for (const [key, id] of bindings) if (id === ended.id) bindings.delete(key);
    const tell = () => { for (const listener of listeners) listener(ended); };
    if (options.later) setTimeout(tell, 20);
    else tell();
    return ended;
  }
  const port: AgentDelegations = {
    register(entry) { rules.set(entry.place, entry); },
    async appoint(context, asked) {
      const held = at(context.workspace, asked.place).filter((entry) => entry.role === asked.role);
      const others = held.find((entry) => entry.appointedBy !== asked.appointedBy);
      if (others) throw new WorkspaceError("conflict", "Another person's agent holds this role here.");
      const same = held.find((entry) => entry.agent.id === asked.agent.id);
      if (same) return same;
      for (const entry of held) finish(entry, "replaced", asked.appointedBy);
      const startsAt = asked.startsAt ?? now();
      const expiresAt = await endOf(context.workspace, startsAt, asked.expiresAt);
      const delegation: AgentDelegation = {
        id: randomUUID(), workspace: context.workspace, place: asked.place, role: asked.role, agent: asked.agent, appointedBy: asked.appointedBy,
        free: [...asked.free], ask: [...asked.ask], never: [...asked.never], source: asked.source, startsAt,
        ...(expiresAt !== undefined ? { expiresAt } : {}), revision: 1,
      };
      kept.set(delegation.id, delegation);
      return delegation;
    },
    inForce: async (workspace, place) => at(workspace, place),
    async update(context, id, revision, change) {
      const delegation = kept.get(id);
      if (!delegation || delegation.workspace !== context.workspace || !live(delegation)) throw new WorkspaceError("not_found", "There is no such appointment in force.");
      if (delegation.appointedBy !== context.actor.id || namesAgent(context)) throw new WorkspaceError("forbidden", "Only its appointer changes an appointment.");
      if (delegation.revision !== revision) throw new WorkspaceError("conflict", "The appointment changed since it was read.");
      const { expiresAt: _expiresAt, ...rest } = delegation;
      // A renewal counts from now, not from when the appointment began.
      const expiresAt = change.expiresAt === undefined ? delegation.expiresAt : await endOf(context.workspace, now(), change.expiresAt);
      const next: AgentDelegation = {
        ...rest, free: change.free ?? delegation.free, ask: change.ask ?? delegation.ask, never: change.never ?? delegation.never,
        ...(expiresAt !== undefined ? { expiresAt } : {}), revision: delegation.revision + 1,
      };
      kept.set(id, next);
      return next;
    },
    async end(context, id, reason) {
      const delegation = kept.get(id);
      if (!delegation || delegation.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such appointment.");
      if (delegation.endedAt !== undefined) return delegation;
      const person = context.actor.kind === "person" && !namesAgent(context);
      const may = context.actor.kind === "system" || (person && (delegation.appointedBy === context.actor.id || administers(context.role)
        || await rules.get(delegation.place.type)?.mayStop(context, delegation)));
      if (!may) throw new WorkspaceError("forbidden", "Only its appointer, an administrator or whoever its place lets stop it ends an appointment.");
      return finish(delegation, reason, person ? context.actor.id : undefined);
    },
    async bind(id, binding: AppointmentBinding) {
      const delegation = kept.get(id);
      if (delegation && live(delegation)) bindings.set(appointmentBindingKey(binding), id);
    },
    async runAppointment(workspace, run) {
      const id = bindings.get(appointmentBindingKey({ run }));
      const found = id ? kept.get(id) : undefined;
      return found?.workspace === workspace ? found.id : undefined;
    },
    async mayAppoint() { return { allowed: true as const }; },
    onEnd(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async rule(context, definition, input, resumes) {
      if (!namesAgent(context)) return undefined;
      const offered = hostActs.act(definition.id);
      if (!offered.length) return undefined;
      const agent = context.actor.agent?.id ?? context.actor.id;
      const under = appointmentOf({ mark: appointmentMark(context), run: context.correlationId, ...(resumes ? { request: resumes.request } : {}) }, (key) => {
        const bound = kept.get(bindings.get(key) ?? "");
        // A binding is taken only for the delegation's own agent, read again as in force.
        return bound && live(bound) && bound.agent.id === agent ? bound.id : undefined;
      });
      for (const act of offered) {
        const place = await act.placeOf(input, context);
        const delegation = place && at(context.workspace, place).find((entry) => entry.role === act.role && entry.agent.id === agent);
        const listed = delegation && place ? delegationRules(delegation, { capability: definition.id, place, agent, marked: under, now: now() }) : "outside";
        const guard = listed !== "outside" && act.guard ? await act.guard(input, context, delegation!) : undefined;
        const ruling = roleActRuling(act, { listed, appointed: under !== undefined, ...(guard ? { guard } : {}) });
        if (ruling === undefined) continue;
        return {
          ruling, ...(listed !== "outside" ? { delegation: delegation! } : {}), because: listed === "outside" ? "unappointed" : guard ? "guard" : "list",
          ...(ruling === "ask" ? { asks: "managers" as const } : {}),
        };
      }
      return undefined;
    },
    of: async (workspace, agent) => [...kept.values()].filter((entry) => entry.workspace === workspace && entry.agent.id === agent && live(entry)),
    get: async (workspace, id) => { const found = kept.get(id); return found?.workspace === workspace ? found : undefined; },
  };
  return {
    port, hostActs,
    all: () => [...kept.values()],
    get: (id: string) => kept.get(id),
    /** Ends by the keeper's own events, as Identity does for a suspended member or a paused agent. */
    finish: (id: string, reason: DelegationEnd) => { const found = kept.get(id); return found && finish(found, reason); },
    /** What the sweep asks the place's module, the net under its events. */
    async sweep() {
      for (const delegation of [...kept.values()].filter(live)) {
        const reason = await rules.get(delegation.place.type)?.ended(delegation);
        if (reason) finish(delegation, reason);
      }
    },
  };
}

/** People's Workspace Agents by person: each has one or none, and one can be paused. */
export function standInAccounts(agents: Record<string, { id: string; name: string; paused?: boolean; of?: string }>, workspace = "acme"): AgentAccounts {
  const account = (person: string): AgentAccount | undefined => {
    const agent = agents[person];
    return agent && {
      id: agent.id, workspace, person, name: agent.name, label: agentLabel(agent.name, agent.of ?? person), active: true,
      ...(agent.paused ? { pausedAt: 1 } : {}), createdAt: 1,
    };
  };
  const all = () => Object.keys(agents).map((person) => account(person)!);
  return {
    async open() { throw new Error("The stand-in makes no agent."); },
    of: async (_workspace, id) => all().find((entry) => entry.id === id),
    forPerson: async (_workspace, person) => account(person),
    async rename() { throw new Error("The stand-in renames no agent."); },
    isMemberName: async () => false,
    list: async () => all(),
    people: async (_workspace, ids) => all().filter((entry) => ids.includes(entry.id)).map((entry) => ({ id: entry.id, name: entry.label })),
  };
}

/** The module that runs agents: it keeps what it was woken for and does what the test tells it to. */
export function standInRuns() {
  const wakes: { context: ExecutionContext; wake: SpaceAgentWake; run: string }[] = [];
  const cancelled: { workspace: string; delegation: string; only?: "managed" }[] = [];
  const state: { available: Record<"personal" | "organization" | "space", Availability>; act?: (context: ExecutionContext, wake: SpaceAgentWake) => Promise<void> } = {
    available: { space: { state: "ready" }, personal: { state: "ready" }, organization: { state: "ready" } },
  };
  const port: SpaceAgentRuns = {
    available: async (_workspace, kind) => state.available[kind],
    async wake(context, wake, started) {
      // A run names itself by its chain, as Copilot's runs do: the calls it makes carry it.
      const run = `standin.run:${randomUUID()}`;
      await started(run);
      wakes.push({ context, wake, run });
      await state.act?.(context, wake);
    },
    async cancel(workspace, delegation, only) { cancelled.push({ workspace, delegation, ...(only ? { only } : {}) }); },
  };
  return { port, wakes, cancelled, state };
}

/**
 * The models module as Chat's summaries need it (CA5): a stand-in that quotes each message it was given, naming its
 * number: a catch-up's point or a digest's item per message (a decision where it says "decide", a question where it
 * asks), and a conclusion with the decided message and each "I'll" as who does what, so that a test reads exactly
 * what reached the model and what came back. Each use's availability is the test's to set; each call is kept with its use, its actor and its prompt.
 */
export function standInModels() {
  const calls: { use: string; actor: string; agent?: string; prompt: string; system: string }[] = [];
  const state: { available: Record<string, Availability>; answer?: (use: string, input: Record<string, unknown>, system: string) => unknown } = { available: {} };
  const port: ModelService = {
    async generate(input, context) {
      await input.authorize?.();
      const user = input.messages.find((message) => message.role === "user");
      const system = input.messages.find((message) => message.role === "system");
      const prompt = typeof user?.content === "string" ? user.content : "";
      calls.push({ use: input.use, actor: context.actor.id, ...(context.actor.agent ? { agent: context.actor.agent.id } : {}), prompt, system: typeof system?.content === "string" ? system.content : "" });
      const given = JSON.parse(prompt || "{}") as Record<string, unknown>;
      const said = typeof system?.content === "string" ? system.content : "";
      const output = state.answer?.(input.use, given, said) ?? (input.use === CHAT_SPACE_TODOS_USE || said.includes("commitment") ? (() => {
        const extracted = typeof given.message === "string" && typeof given.today === "string"
          ? extractDeterministicCommitment(given.message, given.today as PlainDate) : undefined;
        return extracted ? { hasCommitment: true, title: extracted.title, ...(extracted.due ? { dueDate: extracted.due } : {}) } : { hasCommitment: false };
      })() : said.includes("digest") ? {
        items: ((given.messages ?? []) as { number: number; from: string; text: string }[]).map((message) => ({ kind: /decid/i.test(message.text) ? "decision" : /\?$/.test(message.text) ? "question" : "action", text: `${message.from}: ${message.text}`, messages: [message.number] })),
      } : said.includes("conclusion") ? {
        outcome: `Settled in ${((given.messages ?? []) as unknown[]).length} messages.`,
        decision: ((given.messages ?? []) as { text: string }[]).find((message) => /decid/i.test(message.text))?.text ?? "",
        decidedBy: ((given.messages ?? []) as { from: string; text: string }[]).find((message) => /decid/i.test(message.text))?.from ?? "",
        actions: ((given.messages ?? []) as { from: string; text: string }[]).filter((message) => /\bI'll\b/i.test(message.text)).map((message) => ({ who: message.from, what: message.text })),
      } : {
        points: ((given.messages ?? []) as { number: number; from: string; text: string }[]).map((message) => ({ text: `${message.from}: ${message.text}`, messages: [message.number] })),
      });
      return { text: JSON.stringify(output), output, toolCalls: [], finish: "stop", usage: {} };
    },
    async embed() { throw new Error("The stand-in embeds nothing."); },
    async transcribe() { throw new Error("The stand-in transcribes nothing."); },
    async streamTranscribe() { throw new Error("The stand-in transcribes nothing."); },
    async speak() { throw new Error("The stand-in speaks nothing."); },
    async translate() { throw new Error("The stand-in translates nothing."); },
    async draw() { throw new Error("The stand-in draws nothing."); },
    async available(use) { return state.available[use] ?? { state: "ready" }; },
  } as ModelService;
  return { port, calls, state };
}
