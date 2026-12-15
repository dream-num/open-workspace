import { randomUUID } from "node:crypto";
import type { AgentOwnerBadge } from "@open-workspace/core/agent-face";
import type { AgentActor, ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  AGENT_NAME_MAX, AGENT_NOTE_MAX, AGENT_NOTES_MAX, agentApps, agentPersonaIds, agentProfileChanged, firstFace, firstName, isAgentFace, NAMES_SETTING, namesFor,
  type AgentChange, type AgentFace, type AgentNote, type AgentView, type FaceMood, type FaceState,
} from "@open-workspace/copilot-contracts";
import { agentLabel, type AgentAccounts, type AgentLimit } from "@open-workspace/server-core/agents";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { checkedDefinition, stillSvg } from "./face.ts";
import type { Policy } from "./policy.ts";
import type { CopilotRepository, StoredAgent } from "./repository.ts";

/*
 * Each person's Workspace Agent (WA1; WSA-001, WSA-002, WSA-004; decisions 0032, 0043, 0060, 0061): made at its
 * person's first use, with a name from their language's list that no member goes by, a persona, and a face picked from
 * its id. Its person changes the name, the persona and the face within the set; nobody uploads a picture. Where the
 * deployment has accounts, the accounts module keeps its account and its id, and the name it goes by there follows
 * every rename; a workspace without accounts has one person, and the agent's id is Copilot's own.
 *
 * Whether the agent may act is read at every question: it is suspended while its person is not an active member, and
 * does nothing while its person has it paused in My agents.
 */

/** How long what a call of the agent may do is kept for it: the call's own span. */
const PREPARED_MS = 60_000;

export interface AgentsOptions {
  repository: CopilotRepository;
  configuration: ConfigurationService;
  policy: Policy;
  accounts?: AgentAccounts;
  memberships?: Memberships;
  events?: Events;
  prepareFace?: (face: AgentFace) => Promise<void>;
  now?: () => number;
}

export function createAgents(options: AgentsOptions) {
  const { repository, configuration, accounts, memberships, events, policy } = options;
  const now = options.now ?? Date.now;
  const member = async (workspace: string, person: string) => !memberships || (await memberships.of(person)).some((entry) => entry.id === workspace);

  async function view(stored: StoredAgent, name?: string): Promise<AgentView> {
    const display = memberships?.memberDisplay
      ? (await memberships.memberDisplay(stored.workspace, [stored.person]).catch(() => undefined))?.get(stored.person)
      : undefined;
    const profile = !display ? (await memberships?.people(stored.workspace, [stored.person]).catch(() => []))?.[0] : undefined;
    const resolvedName = display ? display.name : (profile?.name ?? name ?? stored.person);
    const owner: AgentOwnerBadge = display
      ? {
          kind: "person",
          id: stored.person,
          ...(display.name ? { name: display.name } : {}),
          ...(display.picture ? { picture: display.picture } : {}),
          state: display.state,
        }
      : {
          kind: "person",
          id: stored.person,
          ...(resolvedName ? { name: resolvedName } : {}),
          ...(profile?.picture ? { picture: profile.picture } : {}),
        };
    return {
      id: stored.id, person: stored.person, name: stored.name, label: agentLabel(stored.name, resolvedName),
      persona: stored.persona, face: stored.face, owner, firstFace: firstFace(stored.id), state: await member(stored.workspace, stored.person) ? "active" : "suspended",
      version: stored.version, createdAt: stored.createdAt, updatedAt: stored.updatedAt,
    };
  }

  /** Whether a name is a member's: the accounts module knows every member's; without accounts, only the one person's. */
  async function memberName(context: ExecutionContext, name: string) {
    const lower = name.trim().toLowerCase();
    if (accounts) return accounts.isMemberName(context.workspace, name);
    const own = context.actor.name.toLowerCase();
    return own === lower || own.startsWith(`${lower} `);
  }

  /** The first name offered: from the organization's list or the person's language's, never a member's. */
  async function offeredName(context: ExecutionContext, seed: string) {
    const own = await configuration.value<string[]>(NAMES_SETTING, placesOf(context.workspace));
    const names = own?.length ? own : namesFor(context.localization?.uiLocale);
    const start = names.indexOf(firstName(seed, names));
    for (let step = 0; step < names.length; step++) {
      const name = names[(start + step) % names.length];
      if (!await memberName(context, name)) return name;
    }
    return `${names[start]} ${seed.slice(-4)}`;
  }

  /** The caller's agent, made at their first use (WSA-002). */
  async function ensure(context: ExecutionContext, prepareExisting = false): Promise<StoredAgent> {
    if (context.actor.kind !== "person" || context.actor.agent) throw new WorkspaceError("forbidden", "Only a person has a Workspace Agent.");
    const found = await repository.agent(context.workspace, context.actor.id);
    if (found) {
      // A failed backfill must leave an older profile readable. The next profile read retries.
      if (prepareExisting) await options.prepareFace?.(found.face).catch(() => undefined);
      return found;
    }
    if (!await member(context.workspace, context.actor.id)) throw new WorkspaceError("forbidden", "Only a member of the organization has an agent in it.");
    const seed = randomUUID();
    const name = await offeredName(context, seed);
    const account = accounts ? await accounts.open(context.workspace, { id: context.actor.id, name: context.actor.name }, name) : undefined;
    const id = account?.id ?? `agent-${seed}`;
    const at = now();
    const made: StoredAgent = {
      workspace: context.workspace, person: context.actor.id, id, name: account?.name ?? name, persona: "cheerful", face: firstFace(id), version: 1, createdAt: at, updatedAt: at,
    };
    // Its face's definition is checked before the face is kept (decision 0061, point 7).
    checkedDefinition(made.face);
    const kept = await repository.atomically(async (store) => {
      if (!await store.putAgent(made, 0)) return undefined;
      await events?.publish(context, "copilot.agent.created", { agent: id, name: made.name }, { subject: id });
      return made;
    });
    // Status can be requested during first use. Make the winning profile visible before slow picture I/O.
    const agent = kept ?? (await repository.agent(context.workspace, context.actor.id))!;
    await options.prepareFace?.(agent.face).catch(() => undefined);
    return agent;
  }

  /**
   * Since when the person's agent is paused, when it is (AGP-041). The pause is the account's, which the accounts
   * module keeps and the person sets in My agents; where there are no accounts, nothing pauses it.
   */
  const pausedAt = async (workspace: string, person: string) => (await accounts?.forPerson(workspace, person).catch(() => undefined))?.pausedAt;

  /** Why the agent a call names may not act, or nothing when it is its actor's, its person a member and it is not paused. */
  async function standing(context: ExecutionContext): Promise<AgentLimit | undefined> {
    const named = context.actor.agent;
    const agent = named && await repository.agent(context.workspace, context.actor.id);
    if (!agent || agent.id !== named!.id) return { access: "off", reason: "This agent does not act for you." };
    if (!await member(context.workspace, context.actor.id)) return { access: "off", reason: "This agent is suspended: its person is not an active member of the organization." };
    if (await pausedAt(context.workspace, context.actor.id) !== undefined) return { access: "off", reason: "This agent is paused: its person paused it in My agents, and resumes it there." };
    return undefined;
  }
  const prepared = new Map<string, { at: number; refusal?: AgentLimit; limits: Map<string, AgentLimit> }>();
  const callKey = (context: ExecutionContext) => `${context.workspace}\n${context.requestId}\n${context.actor.id}\n${context.actor.agent?.id ?? ""}`;

  return {
    ensure,
    pausedAt,
    async delegatedResource(context: ExecutionContext, action: "read" | "edit", target?: { person?: string; all?: boolean }) {
      if (!context.delegation || context.actor.kind !== "person") return [];
      // The caller's own grant cannot stand for an administrative selection.
      if (target?.all || (target?.person !== undefined && target.person !== context.actor.id)) return [];
      // A refused first read must not create an agent for its person.
      const agent = await repository.agent(context.workspace, context.actor.id);
      return agent ? [{ resource: { workspace: context.workspace, type: "copilot.agent", id: agent.id }, action }] : [];
    },
    async get(context: ExecutionContext): Promise<AgentView> {
      return view(await ensure(context, true), context.actor.name);
    },

    /**
     * The caller's agent's face drawn still, as SVG (decision 0061, point 5): its own face, or a face of the set given
     * to see it before keeping it, in a state and a mood, named by the agent's label.
     */
    async face(context: ExecutionContext, input: { face?: AgentFace; state?: FaceState; mood?: FaceMood; size?: number }) {
      const agent = await view(await ensure(context), context.actor.name);
      if (input.face !== undefined && !isAgentFace(input.face)) throw new WorkspaceError("invalid_input", "A face is a shape of the workspace's set, a body color and an eyes' color, each as #rrggbb.");
      const face = input.face ? { shape: input.face.shape, color: input.face.color.toLowerCase(), eyes: input.face.eyes.toLowerCase() } : agent.face;
      // A suspended agent is shown still at rest, whatever state is asked (WSA-001).
      const state = agent.state === "suspended" ? "idle" : input.state ?? "idle";
      return { face, state, mood: input.mood ?? "neutral", label: agent.label, svg: stillSvg(face, { label: agent.label, state, mood: input.mood, size: input.size }) };
    },

    async update(context: ExecutionContext, change: AgentChange): Promise<AgentView> {
      const current = await ensure(context);
      if (change.expectedVersion !== current.version) throw new WorkspaceError("conflict", `The agent was changed since it was read (version ${current.version}, read at ${change.expectedVersion}). Read it again.`);
      const next: StoredAgent = { ...current, version: current.version + 1, updatedAt: now() };
      const changed: string[] = [];
      if (change.name !== undefined && change.name.trim() !== current.name) {
        const name = change.name.trim();
        if (!name || name.length > AGENT_NAME_MAX) throw new WorkspaceError("invalid_input", `An agent's name is 1 to ${AGENT_NAME_MAX} characters.`);
        if (await memberName(context, name)) throw new WorkspaceError("conflict", `${name} is the name of a member of this organization; an agent takes a name of its own.`);
        next.name = name;
        changed.push("name");
      }
      if (change.persona !== undefined && change.persona !== current.persona) {
        if (!agentPersonaIds.includes(change.persona)) throw new WorkspaceError("invalid_input", `A persona is one of ${agentPersonaIds.join(", ")}.`);
        next.persona = change.persona;
        changed.push("persona");
      }
      if (change.face !== undefined) {
        // A face is a shape of the set and two colors, nothing else: no picture and no face from elsewhere (decision 0060).
        if (!isAgentFace(change.face)) throw new WorkspaceError("invalid_input", "A face is a shape of the workspace's set, a body color and an eyes' color, each as #rrggbb.");
        const face = { shape: change.face.shape, color: change.face.color.toLowerCase(), eyes: change.face.eyes.toLowerCase() };
        checkedDefinition(face);
        if (JSON.stringify(face) !== JSON.stringify(current.face)) { next.face = face; changed.push("face"); }
      }
      if (!changed.length) return view(current, context.actor.name);
      if (changed.includes("face")) await options.prepareFace?.(next.face);
      const commit = (rename?: () => Promise<void>) => repository.atomically(async (store) => {
        if (!await store.putAgent(next, current.version)) throw new WorkspaceError("conflict", "The agent was changed meanwhile. Read it again.");
        await rename?.();
        await events?.publish(context, agentProfileChanged, { agent: current.id, changed }, { subject: current.id });
      });
      if (changed.includes("name") && accounts) await accounts.rename(context.workspace, current.id, next.name, commit);
      else await commit();
      return view(next, context.actor.name);
    },

    /** The organization's agents with their state, for its administrators (WSA-041). */
    async list(context: ExecutionContext): Promise<AgentView[]> {
      if (context.actor.agent || !administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators list its agents.");
      return Promise.all((await repository.agents(context.workspace)).map((stored) => view(stored)));
    },

    /** The name a run's calls carry on their actor: the agent, for its person (decision 0032). */
    async acting(context: ExecutionContext): Promise<AgentActor> {
      const agent = await ensure(context);
      return { id: agent.id, name: agentLabel(agent.name, context.actor.name) };
    },

    /**
     * Reads, before a call of the agent's runs, what the authorization service will ask of it during the call: whether
     * the agent is its actor's, and its rule for every app. A module that decides inside its own transaction cannot read
     * Copilot's store or the settings there, so the call's answers are kept for it, by its request, for the call alone.
     */
    async prepare(context: ExecutionContext): Promise<void> {
      const limits = new Map<string, AgentLimit>();
      const refusal = await standing(context);
      if (!refusal) for (const app of agentApps) limits.set(app, await policy.appLimit(context, app));
      const at = now();
      for (const [key, entry] of prepared) if (entry.at < at - PREPARED_MS) prepared.delete(key);
      prepared.set(callKey(context), { at, ...(refusal ? { refusal } : {}), limits });
    },
    /** For the authorization service: the agent a call names must be its actor's and active, then its app's rule holds. */
    async limit(context: ExecutionContext, module: string): Promise<AgentLimit> {
      const kept = prepared.get(callKey(context));
      if (kept) return kept.refusal ?? kept.limits.get(module) ?? { access: "change" };
      return await standing(context) ?? policy.appLimit(context, module);
    },

    async notes(context: ExecutionContext): Promise<AgentNote[]> {
      await ensure(context);
      return (await repository.notes(context.workspace, context.actor.id)).map(({ id, text, createdAt, updatedAt }) => ({ id, text, createdAt, updatedAt }));
    },
    async saveNote(context: ExecutionContext, input: { id?: string; text: string }): Promise<AgentNote> {
      const agent = await ensure(context);
      if (!await policy.memory(context)) throw new WorkspaceError("forbidden", "The agent keeps no memory here: copilot.agentMemory is off.");
      const text = input.text.trim();
      if (!text || text.length > AGENT_NOTE_MAX) throw new WorkspaceError("invalid_input", `A note is 1 to ${AGENT_NOTE_MAX} characters.`);
      const at = now();
      const note = { workspace: context.workspace, person: context.actor.id, id: input.id ?? randomUUID(), text, createdAt: at, updatedAt: at };
      return repository.atomically(async (store) => {
        const kept = await store.notes(context.workspace, context.actor.id);
        const existing = kept.find((entry) => entry.id === note.id);
        if (input.id && !existing) throw new WorkspaceError("not_found", "There is no such note of your agent's.");
        if (!existing && kept.length >= AGENT_NOTES_MAX) throw new WorkspaceError("conflict", `The agent keeps at most ${AGENT_NOTES_MAX} notes. Remove some first.`);
        if (!await store.putNote(note)) throw new WorkspaceError("not_found", "There is no such note of your agent's.");
        await events?.publish(context, "copilot.memory.changed", { agent: agent.id, note: note.id, change: existing ? "corrected" : "added" }, { subject: agent.id });
        return { id: note.id, text, createdAt: existing?.createdAt ?? at, updatedAt: at };
      });
    },
    async removeNotes(context: ExecutionContext, id?: string): Promise<number> {
      const agent = await ensure(context);
      return repository.atomically(async (store) => {
        const removed = await store.removeNotes(context.workspace, context.actor.id, id);
        if (removed) await events?.publish(context, "copilot.memory.changed", { agent: agent.id, ...(id ? { note: id } : {}), change: id ? "removed" : "cleared" }, { subject: agent.id });
        return removed;
      });
    },
    /** What the agent knows of its person, for a run's instructions; nothing when memory is off. */
    async remembered(context: ExecutionContext): Promise<string[]> {
      if (!await policy.memory(context)) return [];
      return (await repository.notes(context.workspace, context.actor.id)).slice(0, 50).map((note) => note.text);
    },
  };
}

export type Agents = ReturnType<typeof createAgents>;
