import { randomUUID } from "node:crypto";
import { CONVERSATION, type AgentNotice, type ChatPerson, type ConversationAgent } from "@open-workspace/chat-contracts";
import { AGENT_NAME_MAX, isAgentFace, type AgentFace, type AgentOwnerBadge } from "@open-workspace/core/agent-face";
import { delegationListProblems, namesAgent, personInPerson, RULING_ORDER, startingLists, type AgentDelegation, type DelegatedAgent, type DelegationEnd, type DelegationLists, type ListedRuling } from "@open-workspace/core/agent-delegation";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { MentionCreated } from "@open-workspace/core/mention";
import { conversationRoute } from "@open-workspace/core/navigation";
import { administers, type WorkspaceRole } from "@open-workspace/core/organization";
import {
  MANAGED_DEFAULTS, SPACE_ROLE_ACTS, spaceAgentCapabilities, spaceAgentDuties, spaceAgentEvents, spaceSourceTypes,
  type SpaceAgentActRule, type SpaceAgentActView, type SpaceAgentDuty, type SpaceAgentMode, type SpaceAgentRoute, type SpaceAgentSource, type SpaceAgentView, type SpaceAgentWelcome,
} from "@open-workspace/core/space-agent";
import { AUDIENCE_DEFAULTS } from "@open-workspace/core/audience";
import { BUILTIN_ROLE_SKILLS, type ActivitySkillRef } from "@open-workspace/core/skills";
import type { InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import { withAppointment, type AgentDelegations, type DelegationPolicy, type HostActs } from "@open-workspace/server-core/agent-delegations";
import { agentLabel, type AgentAccounts } from "@open-workspace/server-core/agents";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { Skills } from "@open-workspace/server-core/skills";
import { spaceAgentId, type SpaceAgentRuns, type SpaceAgentWake } from "@open-workspace/server-core/space-agents";
import { systemContext } from "./projection.ts";
import type { ChatRepository, StoredConversation, StoredMember, StoredSpaceAgent } from "./repository.ts";
import { appointPermission } from "./rules.ts";
import type { Chat } from "./service.ts";
import type { ChatSettings } from "./settings.ts";

/*
 * The agent of a space (CA1; requirements-agent-host, AGH-200 to AGH-204; docs/design/agent-host.md, section 10). A
 * manager appoints a dedicated identity, their own Workspace Agent, or the organization's where its
 * administrators gave it the space (AGH-002). The appointment is an agent delegation of the place `chat.conversation`,
 * which the identity module keeps beside its grants (AX1); Chat keeps what is the space's: the mode, the duties, the
 * sources and the tone, which stay when an appointment ends.
 *
 * - Only a manager appoints, changes what the agent does or turns managed mode on; a member and a guest are refused
 *   with the reason, an agent always. An encrypted space has no agent, and neither has a conversation that is no space.
 * - The agent acts on a member's message that mentions it. In managed mode it also acts by itself (CA2 builds that
 *   wake); nothing is posted unprompted in the mode `mentioned`.
 * - A dedicated identity reads only common history and survives manager changes. A person-backed appointment
 *   ends when its appointer leaves or loses management rights. Deleting the space ends either kind.
 */

const PLACE = "chat.conversation" as const;
const ROLE = "spaceAgent" as const;
const DAY = 86_400_000;
const durations: Record<string, number | undefined> = { P1D: DAY, P7D: 7 * DAY, P30D: 30 * DAY, P90D: MANAGED_DEFAULTS.appointmentDays * DAY, until_revoked: undefined };

/** What tells the managers that the space's agent stopped, without the space's name or anything written in it. */
export const agentStoppedMessages = {
  "en-US": {
    "chat.spaceAgent.defaultName": "Group Assistant",
    "chat.agentStopped.title": "A space's agent stopped",
    "chat.agentStopped.stopped": "{agent} was stopped and no longer acts in the space. A manager can appoint an agent again.",
    "chat.agentStopped.appointerLeft": "{agent} no longer acts in the space: whoever appointed it left or is no longer a manager. Another manager can appoint an agent.",
    "chat.agentStopped.expired": "{agent}'s appointment to the space ran out. A manager can appoint it again.",
    "chat.agentStopped.other": "{agent} no longer acts in the space. A manager can appoint an agent again.",
  },
  "zh-CN": {
    "chat.spaceAgent.defaultName": "群助手",
    "chat.agentStopped.title": "空间的智能体已停止",
    "chat.agentStopped.stopped": "{agent} 已被停止，不再在该空间中行动。管理员可以重新委任智能体。",
    "chat.agentStopped.appointerLeft": "{agent} 不再在该空间中行动：委任它的人已离开或不再是管理员。其他管理员可以委任智能体。",
    "chat.agentStopped.expired": "{agent} 在该空间的委任已到期。管理员可以再次委任。",
    "chat.agentStopped.other": "{agent} 不再在该空间中行动。管理员可以重新委任智能体。",
  },
};

/** How one kind of source is read for one person: its name where they may open it, and whether they may. */
export interface SpaceSourceReader {
  /** The source's name for the person in `context`, or `undefined` where they may not open it or it is gone. */
  name(context: ExecutionContext, id: string): Promise<string | undefined>;
  reads(context: ExecutionContext, id: string): Promise<boolean>;
}

export interface SpaceAgentDeps {
  chat: Pick<Chat, "within" | "rolesOf" | "sendAsAgent">;
  repository: ChatRepository;
  settings: Pick<ChatSettings, "agents" | "guestsAllowed" | "value">;
  /** The keeper of appointments (AX1), looked up when used: it starts after Chat. */
  delegations(): AgentDelegations | undefined;
  delegationPolicy?(): DelegationPolicy | undefined;
  hostActs?(): HostActs | undefined;
  /** People's Workspace Agents: the accounts, and where it is installed the module that gives them a face. */
  accounts?(): AgentAccounts | undefined;
  faces?(): Pick<InsideAgentFeed, "identity"> | undefined;
  serviceAccounts?: ServiceAccounts;
  /** Whether the organization's administrators gave this space to this service account (WSA-005; announcements.ts). */
  given?(workspace: string, conversation: string, account: string): Promise<boolean>;
  /** The organization's agents that may be offered for this space, by service account id: each is still checked with `given`. */
  candidates?(workspace: string, conversation: string): Promise<string[]>;
  runs(): SpaceAgentRuns | undefined;
  skills?(): Pick<Skills, "forRole" | "roleOptions"> | undefined;
  documents?: Documents;
  authorization?: Authorization;
  memberships?: Pick<Memberships, "people" | "memberDisplay" | "groupsOf" | "groupExists">;
  notifications?: Pick<Notifications, "notify">;
  /** Called after an appointment, update, or mode change commits so dependent schedules register synchronously. */
  onChanged?(workspace: string, conversation: string): Promise<void>;
  events?: Events;
  log?(error: unknown): void;
  now?: () => number;
  /** How long to wait before each new try to record an end Chat failed to record when told of it; the tests shorten it. */
  retryDelays?: readonly number[];
}

type Input = Record<string, unknown>;
type Source = Pick<SpaceAgentSource, "type" | "id">;

/** The code a program reads for each reason the page names (`appointPermission`); every other reason is `forbidden`. */
const refusalCodes: Record<string, ErrorCode | undefined> = {
  notSpace: "precondition_failed", agentEncrypted: "precondition_failed", agentsNotInstalled: "not_enabled", agentsOff: "not_enabled", agentsNoModel: "not_configured", agentsUnavailable: "unavailable",
};
const forbidden = (message: string) => new WorkspaceError("forbidden", message);
const noAgent = () => new WorkspaceError("not_found", "This space has no agent.");

export function spaceAgents(deps: SpaceAgentDeps) {
  const { chat, repository, settings, events } = deps;
  const now = deps.now ?? Date.now;
  const enabled = (workspace: string) => settings.value<boolean>(workspace, "chat.agents.allowed");
  const place = (conversation: string) => ({ type: PLACE, id: conversation });

  // ---------------------------------------------------------------------------------------------------------------
  // Sources (AGH-201). A source is named by the managers and read for each reader: its name is given only to someone
  // who may open it, and a manager is told how many members cannot (the lead's reading, 2026-12-04). Drive answers
  // for files and folders. Nobody answers yet for a site or a knowledge source one member at a time, so those cannot
  // be named until their modules say who reads them: a source nobody can check is never used in public.

  const drive: SpaceSourceReader | undefined = deps.documents && {
    async name(context, id) { return (await deps.documents!.find(callerOf(context), id))?.name; },
    reads: (context, id) => deps.documents!.allowed(callerOf(context), id, "read"),
  };
  const readers = new Map<string, SpaceSourceReader>(drive ? [["drive.file", drive], ["drive.folder", drive]] : []);

  const asMember = (workspace: string, user: string, role: WorkspaceRole): ExecutionContext =>
    ({ workspace, role, actor: { id: user, name: user, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID() });

  /** How many of the space's current members cannot open each source: every one of them where nobody can be asked. */
  async function unreadable(workspace: string, conversation: string, sources: Source[]) {
    const counts = new Map<string, number>();
    if (!sources.length) return counts;
    const members = await repository.activeMemberIds(workspace, conversation);
    const roles = await chat.rolesOf(workspace, members);
    const present = members.filter((user) => roles.has(user));
    for (const source of sources) {
      const reader = readers.get(source.type);
      let count = 0;
      // A space of more people than an audience is checked for is not asked one by one: its sources are not used (design, section 9).
      if (!reader || present.length > AUDIENCE_DEFAULTS.principals) count = present.length;
      else for (const user of present) if (!await reader.reads(asMember(workspace, user, roles.get(user)!), source.id).catch(() => false)) count += 1;
      counts.set(`${source.type}\u0000${source.id}`, count);
    }
    return counts;
  }

  async function sourcesFor(context: ExecutionContext, conversation: string, sources: Source[], manager: boolean): Promise<SpaceAgentSource[]> {
    const counts = manager ? await unreadable(context.workspace, conversation, sources) : undefined;
    const shown: SpaceAgentSource[] = [];
    for (const source of sources) {
      const name = await readers.get(source.type)?.name(context, source.id).catch(() => undefined);
      shown.push({
        type: source.type, id: source.id, ...(name !== undefined ? { name } : { restricted: true as const }),
        ...(counts ? { unreadableBy: counts.get(`${source.type}\u0000${source.id}`) ?? 0 } : {}),
      });
    }
    return shown;
  }

  /** The sources a manager names: each of a kind that can be checked, and one the manager may open. */
  async function chosenSources(context: ExecutionContext, value: unknown, kept: Source[]): Promise<Source[]> {
    const asked = (value as Source[]).map(({ type, id }) => ({ type, id }));
    const chosen: Source[] = [];
    for (const source of asked) {
      if (!spaceSourceTypes.includes(source.type)) throw new WorkspaceError("invalid_input", `A source is one of ${spaceSourceTypes.join(", ")}.`);
      if (chosen.some((entry) => entry.type === source.type && entry.id === source.id)) continue;
      // One that is already the space's stays, whoever named it: a manager who cannot open it may still keep or drop it.
      if (!kept.some((entry) => entry.type === source.type && entry.id === source.id)) {
        const reader = readers.get(source.type);
        if (!reader) throw new WorkspaceError("unsupported", `A source of the kind ${source.type} cannot be checked for the space's members yet, so the agent could not use it. Name Drive files and folders.`);
        if (!await reader.reads(context, source.id).catch(() => false)) throw forbidden("Name a source you can open.");
      }
      chosen.push(source);
    }
    return chosen;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Whose agent (AGH-002).

  async function faceOf(workspace: string, agent: NonNullable<StoredSpaceAgent["agent"]>): Promise<AgentFace | undefined> {
    if (agent.kind === "space") return agent.face;
    if (agent.kind === "organization") return (await deps.serviceAccounts?.of(agent.id))?.agentProfile?.face;
    return agent.person ? (await deps.faces?.()?.identity?.(workspace, agent.person).catch(() => undefined))?.face : undefined;
  }

  /** The caller's own Workspace Agent: the one they have, never one made for the occasion. */
  async function ownAgent(context: ExecutionContext): Promise<DelegatedAgent | undefined> {
    const person = context.actor.id;
    const account = await deps.accounts?.()?.forPerson(context.workspace, person);
    if (account) return account.active && !account.pausedAt && account.person === person ? { kind: "personal", id: account.id, name: account.name, person } : undefined;
    // A workspace without accounts keeps no agent accounts: the module that runs the agent names it.
    if (deps.accounts?.()) return undefined;
    const known = await deps.faces?.()?.identity?.(context.workspace, person).catch(() => undefined);
    return known && { kind: "personal", id: known.id, name: known.name, person };
  }

  /** The organization's agent, where its administrators gave it this space. Anything else is not found: nothing is said of other accounts. */
  async function organizationAgent(workspace: string, conversation: string, id: string): Promise<DelegatedAgent | undefined> {
    const account = await deps.serviceAccounts?.of(id);
    if (!account?.active || account.workspace !== workspace || !await deps.given?.(workspace, conversation, id)) return undefined;
    return { kind: "organization", id: account.id, name: account.name };
  }

  function defaultName(context: ExecutionContext) {
    return agentStoppedMessages[context.localization?.uiLocale?.startsWith("zh") ? "zh-CN" : "en-US"]["chat.spaceAgent.defaultName"];
  }

  function dedicated(context: ExecutionContext, conversation: string): DelegatedAgent {
    return { kind: "space", id: spaceAgentId(context.workspace, conversation), name: defaultName(context) };
  }

  type AppointedAgent = NonNullable<StoredSpaceAgent["agent"]>;
  const displayName = (context: ExecutionContext, agent: AppointedAgent) =>
    agent.kind === "space" && !agent.customName ? defaultName(context) : agent.name;

  // A space controls its own presentation only. The delegation keeps its original identity and grants.
  function withIdentity(context: ExecutionContext, agent: AppointedAgent, input: Input): AppointedAgent {
    if (input.displayName === undefined && input.face === undefined) return agent;
    if (agent.kind !== "space") throw new WorkspaceError("invalid_input", "Only a dedicated assistant can be customized here.");
    if (input.displayName !== undefined && (typeof input.displayName !== "string" || [...input.displayName].length > AGENT_NAME_MAX
      || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(input.displayName))) {
      throw new WorkspaceError("invalid_input", "Choose a short, single-line assistant name.");
    }
    if (input.face !== undefined && !isAgentFace(input.face)) throw new WorkspaceError("invalid_input", "Choose a supported assistant face.");
    const name = input.displayName === undefined ? (agent.customName ? agent.name : "") : input.displayName.trim();
    const face = input.face ?? agent.face;
    return { kind: "space", id: agent.id, name: name || defaultName(context), ...(name && { customName: true }), ...(face && { face }) };
  }

  async function offered(context: ExecutionContext, conversation: string) {
    const own = await ownAgent(context);
    const spacePolicy = await deps.delegationPolicy?.()?.space?.(context.workspace, context.actor.id);
    const organization: DelegatedAgent[] = [];
    if (spacePolicy?.organizationAgent !== false) {
      for (const id of new Set(await deps.candidates?.(context.workspace, conversation) ?? [])) {
        const agent = await organizationAgent(context.workspace, conversation, id);
        if (agent) organization.push(agent);
      }
    }
    const shown = async (agent: DelegatedAgent) => {
      const face = await faceOf(context.workspace, agent);
      return { id: agent.id, name: agent.name, ...(face ? { face } : {}) };
    };
    return { space: await shown(dedicated(context, conversation)), ...(own ? { own: await shown(own) } : {}), organization: await Promise.all(organization.map(shown)) };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Whether a space can have an agent at all, and who may appoint.

  /** Whether an agent can be appointed and run in the organization now, with the reason when not; `false` where appointments or the agents' runs are not installed. */
  async function availability(context: Pick<ExecutionContext, "workspace">): Promise<false | Availability> {
    if (!deps.delegations()) return false;
    if (!(await settings.agents(context.workspace)).allowed) {
      return { state: "not_enabled", reason: "Your organization has turned agents for spaces off. An administrator turns them on in Admin › Apps › Chat." };
    }
    const runs = deps.runs();
    if (!runs) return false;
    const space = await runs.available(context.workspace, "space");
    if (space.state === "ready") return space;
    const personal = await runs.available(context.workspace, "personal");
    if (personal.state === "ready") return personal;
    const organization = await runs.available(context.workspace, "organization");
    return organization.state === "ready" ? organization : personal;
  }

  /**
   * Appointing, changing what the agent does, turning managed mode on and stopping it are a person's own acts
   * (AGH-002, AGH-013): an agent never does them, and neither does an app acting for a manager, whatever it was granted.
   */
  const inPerson = (context: ExecutionContext, act: "change" | "stop") => {
    if (personInPerson(context)) return;
    const who = namesAgent(context) ? "An agent" : "An app acting for a person";
    throw forbidden(act === "change"
      ? `${who} does not appoint a space's agent, change what it does or turn managed mode on. A manager of the space does that in person.`
      : `${who} does not end a space agent's appointment. Its appointer, a manager of the space or an administrator does that in person.`);
  };

  /** The space and the caller's place in it, once they may appoint or change its agent (HAT-73). */
  async function manages(context: ExecutionContext, id: string) {
    inPerson(context, "change");
    const { conversation, member, role } = await chat.within(context, id);
    const permission = appointPermission(conversation, member, role, await availability(context));
    if (!permission.allowed) throw new WorkspaceError(refusalCodes[permission.why] ?? "forbidden", permission.reason);
    return { conversation, member };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // What is shown.

  async function relatedFor(context: ExecutionContext, routes: Pick<SpaceAgentRoute, "conversation" | "topic">[] | undefined): Promise<SpaceAgentRoute[]> {
    if (!routes?.length) return [];
    const shown: SpaceAgentRoute[] = [];
    for (const route of routes) {
      const target = await repository.conversation(context.workspace, route.conversation);
      if (!target || target.deletedAt || target.kind !== "space") continue;
      const member = await repository.member(context.workspace, target.id, context.actor.id);
      const visible = member?.state === "active" || (target.discoverable && context.role !== "guest");
      shown.push({ conversation: route.conversation, topic: route.topic, ...(visible ? { name: target.name } : {}) });
    }
    return shown;
  }

  async function clampedStartingLists(workspace: string, person: string): Promise<DelegationLists> {
    const base = startingLists(SPACE_ROLE_ACTS);
    const policy = deps.delegationPolicy?.();
    if (!policy) return base;
    const clamped: DelegationLists = { free: [], ask: [], never: [] };
    for (const [ruling, caps] of [["free", base.free], ["ask", base.ask], ["never", base.never]] as const) {
      for (const capability of caps) {
        const held = await policy.most(workspace, person, ROLE, capability);
        const effective: ListedRuling = held && RULING_ORDER[held.ruling] < RULING_ORDER[ruling] ? held.ruling : ruling;
        clamped[effective].push(capability);
      }
    }
    return clamped;
  }

  async function actsViewOf(workspace: string, person: string, delegation: AgentDelegation | undefined): Promise<SpaceAgentActView[]> {
    const fallback = startingLists(SPACE_ROLE_ACTS);
    const free = delegation?.free ?? fallback.free;
    const ask = delegation?.ask ?? fallback.ask;
    const never = delegation?.never ?? fallback.never;
    const policy = deps.delegationPolicy?.();
    return Promise.all(SPACE_ROLE_ACTS.map(async (act) => {
      const held = await policy?.most(workspace, person, ROLE, act.capability);
      const listed: ListedRuling = never.includes(act.capability) ? "never" : ask.includes(act.capability) ? "ask" : free.includes(act.capability) ? "free" : act.starts;
      const most: ListedRuling = delegation && delegation.agent.kind !== "personal" && act.capability === "chat.agent.decision" ? "never"
        : held && RULING_ORDER[held.ruling] < RULING_ORDER[act.most] ? held.ruling : act.most;
      const ruling: ListedRuling = RULING_ORDER[most] < RULING_ORDER[listed] ? most : listed;
      return {
        capability: act.capability,
        ruling,
        starts: act.starts,
        most,
        ...("guarded" in act && act.guarded ? { guarded: act.guarded } : {}),
        ...(held && (RULING_ORDER[held.ruling] < RULING_ORDER[act.most] || held.locked)
          ? { policy: { key: held.rule.key, level: held.rule.level, ...(held.locked ? { locked: held.locked } : {}) } }
          : {}),
      };
    }));
  }

  async function resolveSpaceSkill(workspace: string, skillId?: string): Promise<ActivitySkillRef> {
    const skills = deps.skills?.();
    const resolved = skills?.forRole
      ? (await skills.forRole(workspace, "spaceAgent", skillId).catch(() => undefined)) ?? (await skills.forRole(workspace, "spaceAgent").catch(() => undefined))
      : undefined;
    if (resolved) return { id: resolved.id, name: resolved.name, source: resolved.source };
    return { id: BUILTIN_ROLE_SKILLS.spaceAgent.id, name: BUILTIN_ROLE_SKILLS.spaceAgent.name, source: "workspace" };
  }

  async function validateSkill(workspace: string, value: unknown): Promise<string | undefined> {
    if (value === undefined) return undefined;
    const trimmed = String(value).trim();
    if (!trimmed) return "";
    const skills = deps.skills?.();
    if (!skills?.forRole) {
      if (trimmed === BUILTIN_ROLE_SKILLS.spaceAgent.id) return trimmed;
      throw new WorkspaceError("not_found", "There is no such managing skill in this organization.");
    }
    const found = await skills.forRole(workspace, "spaceAgent", trimmed);
    if (!found) throw new WorkspaceError("not_found", "There is no such managing skill in this organization.");
    return found.id;
  }

  async function viewOf(context: ExecutionContext, record: StoredSpaceAgent & { agent: DelegatedAgent }, manager: boolean, delegation?: AgentDelegation): Promise<SpaceAgentView> {
    const face = await faceOf(context.workspace, record.agent);
    const activeDelegation = delegation ?? (record.delegation ? await deps.delegations()?.get(context.workspace, record.delegation).catch(() => undefined) : undefined);
    const routes = await relatedFor(context, record.relatedSpaces);
    const activeSkill = await resolveSpaceSkill(context.workspace, record.skill);
    return {
      conversation: record.conversation,
      agent: { kind: record.agent.kind, id: record.agent.id, name: displayName(context, record.agent), ...(record.agent.person ? { person: record.agent.person } : {}), ...(face ? { face } : {}) },
      mode: record.mode, duties: record.duties, sources: await sourcesFor(context, record.conversation, record.sources, manager),
      ...(record.tone ? { tone: record.tone } : {}),
      skill: activeSkill,
      ...(record.skill ? { skillId: record.skill } : {}),
      ...(record.instructions ? { instructions: record.instructions } : {}),
      ...(record.contacts?.length ? { contacts: record.contacts } : {}),
      ...(record.rules?.length ? { rules: record.rules } : {}),
      ...(record.welcome && (record.welcome.intro || record.welcome.startHere) ? { welcome: record.welcome } : {}),
      ...(routes.length ? { relatedSpaces: routes } : {}),
      ...(manager && record.admitGroups?.length ? { admitGroups: record.admitGroups } : {}),
      acts: await actsViewOf(context.workspace, record.agent.kind !== "personal" ? record.agent.id : activeDelegation?.appointedBy ?? record.appointedBy ?? context.actor.id, activeDelegation),
      appointedBy: record.appointedBy!, appointedAt: record.appointedAt!,
      ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}), revision: record.revision,
    };
  }
  const appointed = (record: StoredSpaceAgent | undefined): record is StoredSpaceAgent & { agent: DelegatedAgent; delegation: string } =>
    Boolean(record?.delegation && record.agent && record.appointedBy);

  /** The agents these spaces show in their headers and lists. */
  async function shown(context: ExecutionContext, conversations: StoredConversation[]): Promise<Map<string, ConversationAgent>> {
    const found = new Map<string, ConversationAgent>();
    const records: (StoredSpaceAgent & { agent: DelegatedAgent; delegation: string })[] = [];
    // An agent whose appointment ended is never shown, though its end was not recorded yet: it is recorded here.
    for (const record of (await repository.spaceAgents(context.workspace, conversations.map((conversation) => conversation.id))).filter(appointed)) {
      if (await standing(context.workspace, record)) records.push(record);
    }
    if (!records.length) return found;
    const persons = [...new Set(records.flatMap((record) => record.agent.person ?? []))];
    const [personRows, displays] = await Promise.all([
      persons.length ? deps.memberships?.people(context.workspace, persons) ?? [] : [],
      persons.length && deps.memberships?.memberDisplay ? deps.memberships.memberDisplay(context.workspace, persons).catch(() => new Map()) : new Map(),
    ]);
    const people = new Map<string, ChatPerson>(personRows.map((person) => [person.id, {
      id: person.id,
      name: person.name,
      ...(person.picture ? { picture: person.picture } : {}),
    }]));
    for (const record of records) {
      const { agent } = record;
      const face = await faceOf(context.workspace, agent);
      let owner: AgentOwnerBadge | undefined;
      let ofPerson: ChatPerson | undefined;
      if (agent.kind === "organization") {
        owner = { kind: "organization" };
      } else if (agent.person) {
        const display = displays.get(agent.person);
        const profile = people.get(agent.person);
        ofPerson = display
          ? { id: agent.person, name: display.name, ...(display.picture ? { picture: display.picture } : {}) }
          : (profile ?? { id: agent.person, name: agent.person });
        owner = {
          kind: "person",
          id: agent.person,
          ...(ofPerson.name ? { name: ofPerson.name } : {}),
          ...(ofPerson.picture ? { picture: ofPerson.picture } : {}),
          ...(display && display.state !== "active" ? { state: display.state } : {}),
        };
      } else if (agent.kind === "personal") {
        owner = { kind: "person" };
      }
      found.set(record.conversation, {
        kind: agent.kind, id: agent.id, name: displayName(context, agent), ...(ofPerson ? { of: ofPerson } : {}),
        ...(owner && { owner }),
        ...(face ? { face } : {}), mode: record.mode, ...(record.duties.includes("summaries") ? { summaries: true as const } : {}),
        ...(record.duties.includes("todos") ? { todos: true as const } : {}),
        ...(record.duties.includes("meetings") ? { meetings: true as const } : {}),
        ...(record.duties.includes("polls") ? { polls: true as const } : {}),
        ...(record.duties.includes("standups") ? { standups: true as const } : {}),
      });
    }
    return found;
  }

  /** The space's agent now, the only one a new mention may name. */
  async function named(context: ExecutionContext, conversation: string) {
    const record = await repository.spaceAgent(context.workspace, conversation);
    return appointed(record) ? { id: record.agent.id, name: displayName(context, record.agent) } : undefined;
  }

  /**
   * The names of agents that mentions already written in the space name: its agent now, the one whose appointment
   * ended last, and an organization's agent by its service account, which the directory does not hold. A mention of
   * the organization's agent keeps its name once the agent stopped acting there.
   */
  async function mentionNames(context: ExecutionContext, conversation: string, ids: string[]) {
    const { workspace } = context;
    const found = new Map<string, string>();
    if (!ids.length) return found;
    const record = await repository.spaceAgent(workspace, conversation);
    for (const agent of [record?.agent, record?.ended?.agent]) if (agent && ids.includes(agent.id) && !found.has(agent.id)) found.set(agent.id, displayName(context, agent));
    for (const id of ids.filter((entry) => !found.has(entry))) {
      const account = await deps.serviceAccounts?.of(id).catch(() => undefined);
      if (account?.workspace === workspace) found.set(id, account.name);
    }
    return found;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // What the space is told.

  async function notice(store: ChatRepository, context: ExecutionContext, conversation: string, value: AgentNotice) {
    const position = await store.nextPosition(context.workspace);
    const id = randomUUID();
    await store.putMessage({
      workspace: context.workspace, conversation, id, eventId: `notice:${id}`, position, thread: "", sender: value.by ?? context.actor.id, sentAt: now(),
      mentions: [], everyone: false, files: [], notice: value,
    });
    await events?.publish(context, "chat.message.created", { conversation, message: id, thread: null, sender: value.by ?? context.actor.id }, { subject: conversation });
  }
  const noticeOf = (change: AgentNotice["change"], agent: DelegatedAgent, by?: string, reason?: DelegationEnd): AgentNotice => ({
    kind: "agent", change, ...(by ? { by } : {}), people: [...new Set([by, agent.person].filter((id): id is string => Boolean(id)))],
    agent: { kind: agent.kind, id: agent.id, name: agent.name, ...(agent.person ? { of: agent.person } : {}) }, ...(reason ? { reason } : {}),
  });

  /** The space's managers who are members of the organization now, read before a transaction begins. */
  async function managersOf(workspace: string, conversation: string) {
    const managers = (await repository.members(workspace, conversation)).filter((member) => member.state === "active" && member.role === "manager").map((member) => member.user);
    const roles = await chat.rolesOf(workspace, managers);
    return managers.filter((user) => roles.has(user) && roles.get(user) !== "guest");
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The end of an appointment (AGH-004, AGH-204, HAT-74). Whoever ended the delegation, Chat brings its own record in
  // line once: the space keeps its duties, sources and tone and names no agent, the space is told by a notice, the
  // managers by a notification, and what was running is cancelled.

  /**
   * Brings the space's record in line with one ended appointment, inside a transaction: the space keeps what is its
   * own and names no agent, a notice tells the space, an event tells programs, and the managers named are notified.
   * Answers whether the record still named that appointment.
   */
  async function settleIn(store: ChatRepository, acting: ExecutionContext, delegation: string, reason: DelegationEnd, by: string | undefined, managers: string[]) {
    const { workspace } = acting;
    const record = await store.spaceAgentByDelegation(workspace, delegation);
    if (!appointed(record)) return false;
    const { delegation: _delegation, agent, appointedBy, appointedAt: _appointedAt, expiresAt: _expiresAt, ...space } = record;
    await store.putSpaceAgent({ ...space, mode: "mentioned", ended: { at: now(), reason, agent, appointedBy: appointedBy!, ...(by ? { by } : {}) }, revision: record.revision + 1, changedAt: now() });
    const live = await store.conversation(workspace, record.conversation);
    if (live && !live.deletedAt) await notice(store, acting, record.conversation, noticeOf("stopped", agent, by, reason));
    await events?.publish(acting, "chat.agent.stopped", { conversation: record.conversation, agent: agent.id, ...(by ? { by } : {}), reason }, { subject: record.conversation });
    if (managers.length && deps.notifications && live && !live.deletedAt) {
      const body = reason === "stopped" ? "stopped" : reason === "appointer_left" ? "appointerLeft" : reason === "expired" ? "expired" : "other";
      await deps.notifications.notify(acting, {
        recipients: managers, app: "chat", category: "agent", key: `chat-agent-stopped:${delegation}`,
        title: { id: "chat.agentStopped.title" }, body: { id: `chat.agentStopped.${body}`, params: { agent: agent.name } },
        link: `/#${conversationRoute(record.conversation)}`, resource: { type: CONVERSATION, id: record.conversation }, ...(by ? { actor: by } : {}),
      });
    }
    return true;
  }

  async function settle(delegation: Pick<AgentDelegation, "id" | "workspace"> & Partial<Pick<AgentDelegation, "ended" | "endedBy">>, context?: ExecutionContext) {
    const { workspace } = delegation;
    const before = await repository.spaceAgentByDelegation(workspace, delegation.id);
    if (!appointed(before)) return;
    const reason = delegation.ended ?? "stopped";
    const by = delegation.endedBy ?? (context?.actor.kind === "person" ? context.actor.id : undefined);
    const acting = context ?? systemContext(workspace);
    // A replaced appointment is followed at once by its successor's notice: the managers are not notified of it.
    const managers = reason === "replaced" ? [] : await managersOf(workspace, before.conversation);
    const ended = await repository.atomically(workspace, (store) => settleIn(store, acting, delegation.id, reason, by, managers));
    if (ended) await deps.runs()?.cancel?.(workspace, delegation.id).catch((error) => deps.log?.(error));
  }

  /** Ends the appointment in force in a space, by the workspace itself, with why. */
  async function end(workspace: string, conversation: string, reason: DelegationEnd, cause?: string) {
    const record = await repository.spaceAgent(workspace, conversation);
    if (!appointed(record)) return;
    const context = systemContext(workspace, cause);
    const ended = await deps.delegations()?.end(context, record.delegation, reason).catch((error) => { deps.log?.(error); return undefined; });
    await settle(ended ?? { id: record.delegation, workspace, ended: reason }, context);
  }

  /** Why an appointment no longer holds by its place, read from the space as it is now. */
  async function lapsed(workspace: string, conversation: string, appointedBy: string, agent: DelegatedAgent): Promise<Extract<DelegationEnd, "place_ended" | "appointer_left"> | undefined> {
    const entry = await repository.conversationMembership(workspace, conversation, appointedBy);
    const space = entry?.conversation ?? await repository.conversation(workspace, conversation);
    if (!space || space.deletedAt || space.kind !== "space" || space.encrypted) return "place_ended";
    if (agent.kind === "space") return undefined;
    if (agent.kind === "organization") return await organizationAgent(workspace, conversation, agent.id) ? undefined : "place_ended";
    if (entry?.member.state !== "active" || entry.member.role !== "manager") return "appointer_left";
    const role = (await chat.rolesOf(workspace, [appointedBy])).get(appointedBy);
    return !role || role === "guest" ? "appointer_left" : undefined;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The keeper of appointments is told what Chat's places are, once it is there.

  let linked: AgentDelegations | undefined;
  let offeredTo: HostActs | undefined;
  /** The conversation a host act targets: named directly, or looked up from the message it acts on (pin/unpin undo). */
  const conversationOf = async (input: Readonly<Record<string, unknown>>, context: ExecutionContext) => {
    if (typeof input.conversation === "string" && input.conversation) return place(input.conversation);
    if (typeof input.message === "string" && input.message) {
      const stored = await repository.message(context.workspace, input.message);
      if (stored) return place(stored.conversation);
    }
    return undefined;
  };
  const guards: Partial<Record<string, (input: Readonly<Record<string, unknown>>, context: ExecutionContext, delegation: AgentDelegation) => Promise<ListedRuling | undefined>>> = {
    // The agent takes back a message of its own; another's is never removed by the agent (the owner, 2026-12-04).
    async "chat.message.remove"(input, context, delegation) {
      const message = typeof input.message === "string" ? await repository.message(context.workspace, input.message) : undefined;
      return message?.app && message.sender === delegation.agent.id && message.conversation === delegation.place.id ? "free" : "never";
    },
    // A member of the organization may be proposed to the managers; a guest is never added by the agent.
    async "chat.member.add"(input, context) {
      const people = Array.isArray(input.people) ? input.people.filter((id): id is string => typeof id === "string") : [];
      const roles = await chat.rolesOf(context.workspace, people);
      return people.length && people.every((id) => roles.has(id) && roles.get(id) !== "guest") ? "ask" : "never";
    },
    // Admitting on a join request (AGH-221): free only where the space is a live discoverable space requiring
    // approval, the space's agent is appointed in managed mode with housekeeping on, and the asker is an active
    // non-guest member matching the space's written admission group rule; otherwise a manager decides.
    async "chat.join.admit"(input, context, delegation) {
      const user = typeof input.user === "string" ? input.user : "";
      if (!user) return "never";
      const role = (await chat.rolesOf(context.workspace, [user])).get(user);
      if (!role || role === "guest") return "never";
      const space = await repository.conversation(context.workspace, delegation.place.id);
      if (!space || space.deletedAt || space.kind !== "space" || !space.discoverable || !space.settings.joinApproval) return "never";
      const record = await repository.spaceAgent(context.workspace, delegation.place.id);
      if (!appointed(record) || record.mode !== "managed" || !record.duties.includes("housekeeping")) return "never";
      if (!delegation.free.includes("chat.join.admit")) return "ask";
      if (!record.admitGroups?.length || !deps.memberships?.groupsOf) return "ask";
      const groups = await deps.memberships.groupsOf(context.workspace, user).catch(() => [] as string[]);
      return record.admitGroups.some((group) => groups.includes(group)) ? "free" : "ask";
    },
  };
  const when: Record<string, string> = {
    "chat.message.send": "Answer in the thread of the message that woke you, as the space's agent.",
    "chat.agent.answer": "Give a public answer in a thread from what every member of the space may read.",
    "chat.agent.digest": "Post the space's scheduled digest or prepare a member's private digest.",
    "chat.agent.conclude": "Post a thread's conclusion when it is resolved or goes quiet.",
    "chat.agent.decision": "Append a confirmed decision to the space's decision log.",
    "chat.agent.todos.propose": "Propose a pending to-do to a member from a commitment in their message.",
    "chat.agent.todos.remind": "Remind a space to-do's owner before it is due or when it is overdue.",
    "chat.agent.todos.weekly": "Post the space's weekly list of open to-dos grouped by owner.",
    "chat.agent.welcome": "Welcome new members who joined the space with its written rules and where to start.",
    "chat.message.pin": "Pin a key decision or file in the space, or propose pinning it to the managers.",
    "chat.message.unpin": "Unpin a pin replaced by a newer one, or propose unpinning it to the managers.",
    "chat.join.admit": "Admit a member on a join request where the space's written admission group rule allows it; otherwise a manager decides.",
    "chat.poll.create": "Create and post a poll in the space when a member asks.",
    "chat.poll.close": "Close an open poll in the space and post its result summary.",
    "chat.poll.remind": "Remind space members who have not voted in an open poll.",
    "chat.survey.create": "Create and post a short survey in the space.",
    "chat.survey.close": "Close a survey in the space, compile results without exposing anonymous authors, and post the summary.",
    "chat.standup.run": "Start a working-day stand-up round and ask participants who are not on leave.",
    "chat.standup.compile": "Compile and post the space's daily stand-up digest at cut-off.",
    "chat.message.remove": "Take back a message you posted yourself. Never another member's.",
    "chat.member.add": "Propose to the managers that a member of the organization be added. Never a guest.",
  };
  function delegations() {
    const found = deps.delegations();
    if (found && found !== linked) {
      linked = found;
      found.register({
        place: PLACE,
        async ended(delegation) {
          if (delegation.role !== ROLE) return undefined;
          return lapsed(delegation.workspace, delegation.place.id, delegation.appointedBy, delegation.agent);
        },
        async held(delegation) {
          if (!await enabled(delegation.workspace).catch(() => false)) return true;
          if (delegation.agent.kind === "personal") return false;
          if (delegation.agent.kind === "organization" && !await organizationAgent(delegation.workspace, delegation.place.id, delegation.agent.id)) return true;
          const current = await repository.spaceAgent(delegation.workspace, delegation.place.id);
          return current?.delegation !== delegation.id;
        },
        async mayStop(context, delegation) {
          const member = await repository.member(context.workspace, delegation.place.id, context.actor.id);
          return member?.state === "active" && member.role === "manager" && context.role !== "guest";
        },
        async name(delegation, reader) {
          const space = await repository.conversation(delegation.workspace, delegation.place.id);
          if (!space || space.deletedAt) return undefined;
          const member = await repository.member(delegation.workspace, delegation.place.id, reader.actor.id);
          if (member?.state === "active" || administers(reader.role) || reader.scopes.includes("admin")) return space.name;
          return undefined;
        },
      });
      found.onEnd((delegation) => {
        if (delegation.place.type === PLACE && delegation.role === ROLE) void settleTold(delegation);
      });
    }
    const acts = deps.hostActs?.();
    if (acts && acts !== offeredTo) {
      offeredTo = acts;
      for (const act of SPACE_ROLE_ACTS) {
        const guard = guards[act.capability];
        // A registry that refuses an act says why; the act is then not offered, which fails closed, and the server goes on.
        try { acts.register({ ...act, role: ROLE, placeOf: conversationOf, ...(guard ? { guard } : {}), when: when[act.capability] ?? "Never: a manager of the space does this in person." }); }
        catch (error) { deps.log?.(error); }
      }
    }
    return found;
  }
  const keeper = () => {
    const found = delegations();
    if (!found) throw new WorkspaceError("not_enabled", "Agents for spaces are not available in this workspace.");
    return found;
  };
  const inForce = async (workspace: string, conversation: string) =>
    (await keeper().inForce(workspace, place(conversation))).find((delegation) => delegation.role === ROLE);

  // ---------------------------------------------------------------------------------------------------------------
  // The net beneath `onEnd`. An end Chat is told of but fails to record is tried again a few times; one it never
  // recorded, because every try failed or the machine that heard of it stopped, is recorded the next time the space's
  // agent is used: whatever reads the keeper's appointment in force brings the space's record in line first.

  const retryDelays = deps.retryDelays ?? [1_000, 10_000, 60_000];
  async function settleTold(delegation: AgentDelegation, attempt = 0) {
    try { await settle(delegation); }
    catch (error) {
      deps.log?.(error);
      if (attempt < retryDelays.length) setTimeout(() => void settleTold(delegation, attempt + 1), retryDelays[attempt]).unref?.();
    }
  }

  /**
   * Whether the appointment a space's record names still stands, bringing the record in line where it does not. The
   * keeper reads the appointment by its id: one that ended is settled with the end the keeper kept, and one whose time
   * ran out before anything ended it is ended as expired and settled. One that has not begun, or that cannot be read
   * now, is left as it is: only an appointment that actually ended is settled.
   */
  async function standing(workspace: string, record: StoredSpaceAgent & { delegation: string }) {
    const found = deps.delegations();
    if (!found) return true;
    let kept: AgentDelegation | undefined;
    try { kept = await found.get(workspace, record.delegation); }
    catch (error) { deps.log?.(error); return true; }
    if (!kept) return true;
    const at = now();
    if (kept.endedAt === undefined && (kept.expiresAt === undefined || kept.expiresAt > at)) return true;
    const ended = kept.endedAt !== undefined ? kept
      : await found.end(systemContext(workspace), kept.id, "expired").catch((error) => { deps.log?.(error); return undefined; });
    if (ended?.endedAt === undefined) return true;
    await settle(ended);
    return false;
  }

  /** The space's record and the keeper's appointment in force there, in line (`standing`). */
  async function reconciled(workspace: string, conversation: string) {
    const record = await repository.spaceAgent(workspace, conversation);
    const delegation = await inForce(workspace, conversation);
    if (!appointed(record) || delegation?.id === record.delegation || await standing(workspace, record)) return { record, delegation };
    return { record: await repository.spaceAgent(workspace, conversation), delegation };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The capabilities (AGH-045).

  const duties = (value: unknown, kept: SpaceAgentDuty[]) => value === undefined ? kept : spaceAgentDuties.filter((duty) => (value as string[]).includes(duty));
  const toneOf = (value: unknown, kept: string | undefined) => value === undefined ? kept : String(value).trim() || undefined;
  async function endOf(context: ExecutionContext, duration: unknown, at: number): Promise<number | undefined> {
    const asked = typeof duration === "string" ? duration : "P90D";
    if (asked === "until_revoked") {
      // The organization's rule for grants decides, as the keeper of appointments applies it (AGP-032).
      if (!(await settings.agents(context.workspace)).untilRevoked) {
        throw new WorkspaceError("forbidden", "Your organization does not let an appointment last until it is stopped. Choose how long it lasts; its appointer renews it.", { detail: { resolution: "forbidden_by_policy", rule: "identity.grantUntilRevoked", level: "organization" } });
      }
      return undefined;
    }
    // The keeper holds it to the organization's longest grant, counted from now: a renewal from the day it is made.
    return at + durations[asked]!;
  }

  /** Who answers what: each a current member of the space who is no guest, each topic once (AGH-213). */
  async function chosenContacts(workspace: string, conversation: string, value: unknown) {
    const asked = (value as { topic: string; person: string }[]).map(({ topic, person }) => ({ topic: topic.trim(), person }));
    const members = new Set(await repository.activeMemberIds(workspace, conversation));
    const roles = await chat.rolesOf(workspace, [...new Set(asked.map((entry) => entry.person))]);
    for (const entry of asked) {
      if (!entry.topic) throw new WorkspaceError("invalid_input", "Name the topic each person answers.");
      if (!members.has(entry.person) || !roles.has(entry.person) || roles.get(entry.person) === "guest") throw new WorkspaceError("invalid_input", "Name a member of the space, who is no guest, for each topic.");
    }
    return asked.filter((entry, index) => asked.findIndex((other) => other.topic.toLowerCase() === entry.topic.toLowerCase()) === index);
  }

  /** Written rules of the space (AGH-220, AGH-225): non-empty trimmed lines, deduplicated. */
  function chosenRules(value: unknown): string[] {
    const cleaned = (value as string[]).map((rule) => rule.trim()).filter(Boolean);
    return [...new Set(cleaned)];
  }

  /** Welcome intro & where to start (AGH-220). */
  function chosenWelcome(value: unknown): SpaceAgentWelcome | undefined {
    if (!value || typeof value !== "object") return undefined;
    const raw = value as { intro?: string; startHere?: string };
    const intro = typeof raw.intro === "string" ? raw.intro.trim() || undefined : undefined;
    const startHere = typeof raw.startHere === "string" ? raw.startHere.trim() || undefined : undefined;
    return intro || startHere ? { ...(intro ? { intro } : {}), ...(startHere ? { startHere } : {}) } : undefined;
  }

  /** Related spaces for off-topic suggestions (AGH-223): each must be another live space the caller can see. */
  async function chosenRelated(context: ExecutionContext, conversation: string, value: unknown): Promise<Pick<SpaceAgentRoute, "conversation" | "topic">[]> {
    const asked = (value as { conversation: string; topic: string }[]).map((entry) => ({ conversation: entry.conversation.trim(), topic: entry.topic.trim() }));
    const kept: Pick<SpaceAgentRoute, "conversation" | "topic">[] = [];
    for (const entry of asked) {
      if (!entry.conversation || !entry.topic) throw new WorkspaceError("invalid_input", "Name another space and the topic it covers.");
      if (entry.conversation === conversation) throw new WorkspaceError("invalid_input", "Name another space, not this one.");
      const target = await repository.conversation(context.workspace, entry.conversation);
      if (!target || target.deletedAt || target.kind !== "space") throw new WorkspaceError("not_found", "There is no such space in this organization.");
      const member = await repository.member(context.workspace, target.id, context.actor.id);
      const visible = member?.state === "active" || (target.discoverable && context.role !== "guest");
      if (!visible) throw new WorkspaceError("not_found", "There is no such space in this organization.");
      if (!kept.some((other) => other.conversation === entry.conversation)) kept.push(entry);
    }
    return kept;
  }

  /** Admission group ids for join requests (AGH-221): each must exist in this organization. */
  async function chosenAdmitGroups(workspace: string, value: unknown): Promise<string[]> {
    const groups = [...new Set((value as string[]).map((group) => group.trim()).filter(Boolean))];
    if (deps.memberships?.groupExists) {
      for (const group of groups) {
        if (!await deps.memberships.groupExists(workspace, group)) throw new WorkspaceError("not_found", `There is no such group (${group}) in this organization.`);
      }
    }
    return groups;
  }

  /** Applies managed-mode act rules to a delegation's lists, enforcing every act's `most` ceiling (AGH-227, HAT-83). */
  function applyActRules(base: DelegationLists, changes: SpaceAgentActRule[]): DelegationLists {
    const next: DelegationLists = { free: [...base.free], ask: [...base.ask], never: [...base.never] };
    for (const { capability, ruling } of changes) {
      next.free = next.free.filter((id) => id !== capability);
      next.ask = next.ask.filter((id) => id !== capability);
      next.never = next.never.filter((id) => id !== capability);
      next[ruling].push(capability);
    }
    const problems = delegationListProblems(next, SPACE_ROLE_ACTS);
    if (problems.length) throw new WorkspaceError("invalid_input", `Managed mode's rules cannot be set that way: ${problems.join("; ")}.`, { retryable: false });
    return next;
  }

  async function appoint(input: Input, context: ExecutionContext) {
    const { conversation } = await manages(context, String(input.conversation));
    const { workspace } = context;
    const local = dedicated(context, conversation.id);
    if (typeof input.agent === "string" && input.agent !== local.id) {
      const spacePolicy = await deps.delegationPolicy?.()?.space?.(workspace, context.actor.id);
      if (spacePolicy && !spacePolicy.organizationAgent) {
        throw new WorkspaceError("forbidden", spacePolicy.organizationBecause ?? "Organization agents may not be appointed to spaces here.", {
          ...(spacePolicy.organizationAgentRule ? { detail: { resolution: "forbidden_by_policy", rule: spacePolicy.organizationAgentRule.key, level: spacePolicy.organizationAgentRule.level } } : {}),
          retryable: false,
        });
      }
    }
    const agent = input.agent === local.id ? local
      : typeof input.agent === "string" ? await organizationAgent(workspace, conversation.id, input.agent) : await ownAgent(context);
    if (!agent) {
      throw typeof input.agent === "string"
        ? new WorkspaceError("not_found", "That agent cannot be appointed here: the organization's agent is appointed only in the spaces its administrators gave it.")
        : new WorkspaceError("precondition_failed", "You have no Workspace Agent to appoint yet, or it is paused. Open your agent first.");
    }
    const identity = withIdentity(context, agent, input);
    const runs = deps.runs();
    const able = await runs?.available(workspace, agent.kind) ?? { state: "not_enabled" as const, reason: "No agent can run here." };
    if (able.state !== "ready") throw new WorkspaceError("not_enabled", able.reason ?? "This agent cannot run here now.");
    // `held` is the appointment in force before this call: the keeper may answer it again, and this call did not make it.
    const { record: before, delegation: held } = await reconciled(workspace, conversation.id);
    // A space has one agent (AGH-025): while another manager's appointment is in force, it is stopped first.
    if (appointed(before) && before.appointedBy !== context.actor.id) {
      throw new WorkspaceError("conflict", `This space has an agent, ${before.agent.name}, appointed by another manager. Stop it before appointing another.`, { hint: "Call chat.agent.stop for this space, then appoint.", hintCapabilities: ["chat.agent.stop"] });
    }
    const at = now();
    const chosenSkill = await validateSkill(workspace, input.skill);
    const chosenInstructions = input.instructions === undefined ? before?.instructions : String(input.instructions).trim() || undefined;
    const chosen = {
      contacts: input.contacts === undefined ? before?.contacts ?? [] : await chosenContacts(workspace, conversation.id, input.contacts),
      duties: duties(input.duties, before?.duties ?? []),
      sources: input.sources === undefined ? before?.sources ?? [] : await chosenSources(context, input.sources, before?.sources ?? []),
      tone: toneOf(input.tone, before?.tone),
      skill: chosenSkill === undefined ? before?.skill : chosenSkill || undefined,
      instructions: chosenInstructions,
      rules: input.rules === undefined ? before?.rules ?? [] : chosenRules(input.rules),
      welcome: input.welcome === undefined ? before?.welcome : chosenWelcome(input.welcome),
      relatedSpaces: input.relatedSpaces === undefined ? before?.relatedSpaces ?? [] : await chosenRelated(context, conversation.id, input.relatedSpaces),
      admitGroups: input.admitGroups === undefined ? before?.admitGroups ?? [] : await chosenAdmitGroups(workspace, input.admitGroups),
    };
    const baseLists = await clampedStartingLists(workspace, context.actor.id);
    const lists = input.actRules === undefined ? baseLists : applyActRules(baseLists, input.actRules as SpaceAgentActRule[]);
    if (agent.kind !== "personal") {
      lists.free = lists.free.filter(id => id !== "chat.agent.decision");
      lists.ask = lists.ask.filter(id => id !== "chat.agent.decision");
      if (!lists.never.includes("chat.agent.decision")) lists.never.push("chat.agent.decision");
    }
    const expiresAt = await endOf(context, input.duration, at);
    const delegation = await keeper().appoint(context, {
      place: place(conversation.id), role: ROLE, agent: { ...agent, name: identity.name }, appointedBy: context.actor.id, ...lists, source: "consent", startsAt: at,
      // Until revoked is asked for in so many words: the keeper reads an absent end as the space's 90 days.
      expiresAt: expiresAt ?? null,
    });
    // Where the caller's own appointment in force was another agent's, the keeper ended it as replaced. Its end is
    // told to Chat by `onEnd` as well, but that usually lands after this transaction: the record is settled here, so
    // the new appointment is written whichever comes first, and the space is told once.
    let replaced: string | undefined;
    let record: StoredSpaceAgent & { agent: DelegatedAgent };
    try {
      record = await repository.atomically(workspace, async (store) => {
        let current = await store.spaceAgent(workspace, conversation.id);
        // Appointing again answers the appointment in force (idempotent): nothing changes and nothing is told twice.
        if (appointed(current) && current.delegation === delegation.id) return current;
        // The keeper holds one space agent in force per space: the caller's earlier one is no longer it.
        if (appointed(current) && current.appointedBy === context.actor.id && await settleIn(store, context, current.delegation, "replaced", context.actor.id, [])) {
          replaced = current.delegation;
          current = await store.spaceAgent(workspace, conversation.id);
        }
        if (appointed(current)) throw new WorkspaceError("conflict", "The space's agent changed meanwhile. Read it again.");
        const next: StoredSpaceAgent & { agent: DelegatedAgent } = {
          workspace, conversation: conversation.id, delegation: delegation.id, agent: identity, mode: "mentioned", duties: chosen.duties, sources: chosen.sources,
          ...(chosen.tone ? { tone: chosen.tone } : {}), ...(chosen.skill ? { skill: chosen.skill } : {}), ...(chosen.instructions ? { instructions: chosen.instructions } : {}),
          ...(chosen.contacts.length ? { contacts: chosen.contacts } : {}),
          ...(chosen.rules.length ? { rules: chosen.rules } : {}), ...(chosen.welcome ? { welcome: chosen.welcome } : {}),
          ...(chosen.relatedSpaces.length ? { relatedSpaces: chosen.relatedSpaces } : {}), ...(chosen.admitGroups.length ? { admitGroups: chosen.admitGroups } : {}),
          ...(current?.digest ? { digest: current.digest } : {}), ...(current?.decisionLog ? { decisionLog: current.decisionLog } : {}), appointedBy: context.actor.id, appointedAt: delegation.startsAt,
          ...(delegation.expiresAt !== undefined ? { expiresAt: delegation.expiresAt } : {}), revision: (current?.revision ?? 0) + 1, changedAt: at,
        };
        await store.putSpaceAgent(next);
        await notice(store, context, conversation.id, noticeOf("appointed", identity, context.actor.id));
        await events?.publish(context, "chat.agent.appointed", { conversation: conversation.id, agent: agent.id, by: context.actor.id, delegation: delegation.id }, { subject: conversation.id });
        return next;
      });
    } catch (error) {
      // An appointment the space does not record would act unseen and could be neither changed nor stopped here: it ends.
      // Only a delegation this call made is ended: one the keeper answered again was in force before and is not this call's.
      if (delegation.id !== held?.id && delegation.id !== before?.delegation) {
        await keeper().end(systemContext(workspace), delegation.id, "replaced").catch((failure) => deps.log?.(failure));
      }
      throw error;
    }
    if (replaced) await deps.runs()?.cancel?.(workspace, replaced).catch((error) => deps.log?.(error));
    await deps.onChanged?.(workspace, conversation.id).catch((error) => deps.log?.(error));
    return { agent: await viewOf(context, record, true, delegation), delegation };
  }

  async function get(input: Input, context: ExecutionContext) {
    const { conversation, member, role } = await chat.within(context, String(input.conversation));
    let record = await repository.spaceAgent(context.workspace, conversation.id);
    // An agent whose appointment ended is never answered, though its end was not recorded yet: it is recorded first.
    if (appointed(record) && !await standing(context.workspace, record)) record = await repository.spaceAgent(context.workspace, conversation.id);
    const manager = member.role === "manager" && role !== "guest";
    // A manager who could appoint is told which agents the space can have: their own, and the organization's where it was given the space.
    const offers = manager && personInPerson(context) && appointPermission(conversation, member, role, await availability(context)).allowed ? { offers: await offered(context, conversation.id) } : {};
    const availableSkills = manager && deps.skills?.()?.roleOptions
      ? await deps.skills()!.roleOptions!(context.workspace, "spaceAgent").catch(() => undefined)
      : undefined;
    return { ...(appointed(record) ? { agent: await viewOf(context, record, manager) } : {}), ...offers, ...(availableSkills ? { availableSkills } : {}) };
  }

  async function update(input: Input, context: ExecutionContext) {
    const { conversation } = await manages(context, String(input.conversation));
    const { workspace } = context;
    const { record: before, delegation: found } = await reconciled(workspace, conversation.id);
    if (!appointed(before)) throw noAgent();
    if (before.revision !== input.revision) throw new WorkspaceError("conflict", "The space's agent changed since you read it. Read it again with chat.agent.get.", { hintCapabilities: ["chat.agent.get"] });
    const identity = withIdentity(context, before.agent, input);
    const sources = input.sources === undefined ? before.sources : await chosenSources(context, input.sources, before.sources);
    const contacts = input.contacts === undefined ? before.contacts ?? [] : await chosenContacts(workspace, conversation.id, input.contacts);
    const rules = input.rules === undefined ? before.rules ?? [] : chosenRules(input.rules);
    const welcome = input.welcome === undefined ? before.welcome : chosenWelcome(input.welcome);
    const relatedSpaces = input.relatedSpaces === undefined ? before.relatedSpaces ?? [] : await chosenRelated(context, conversation.id, input.relatedSpaces);
    const admitGroups = input.admitGroups === undefined ? before.admitGroups ?? [] : await chosenAdmitGroups(workspace, input.admitGroups);
    const chosenSkill = await validateSkill(workspace, input.skill);
    const chosenInstructions = input.instructions === undefined ? before.instructions : String(input.instructions).trim() || undefined;
    let delegation = found;
    if (!delegation || delegation.id !== before.delegation) throw noAgent();
    if (input.duration !== undefined || input.actRules !== undefined) {
      // The appointment's end and delegated act lists are its appointer's to change (AGH-003, AGH-227).
      if (before.agent.kind === "personal" && before.appointedBy !== context.actor.id) {
        throw forbidden(input.duration !== undefined ? "Only the manager who appointed the agent renews its appointment." : "Only the manager who appointed the agent changes its managed-mode act rules.");
      }
      const nextLists = input.actRules !== undefined
        ? applyActRules({ free: delegation.free, ask: delegation.ask, never: delegation.never }, input.actRules as SpaceAgentActRule[])
        : undefined;
      if (before.agent.kind !== "personal" && nextLists && !nextLists.never.includes("chat.agent.decision")) throw forbidden("A space agent has no personal Drive for a decision log.");
      const expiresAt = input.duration !== undefined ? await endOf(context, input.duration, now()) : undefined;
      delegation = await keeper().update(context, delegation.id, delegation.revision, {
        ...(nextLists ?? {}),
        ...(input.duration !== undefined ? { expiresAt: expiresAt ?? null } : {}),
      });
    }
    const renewed = delegation;
    const record = await repository.atomically(workspace, async (store) => {
      const current = await store.spaceAgent(workspace, conversation.id);
      if (!appointed(current) || current.delegation !== renewed.id || current.revision !== input.revision) throw new WorkspaceError("conflict", "The space's agent changed since you read it. Read it again with chat.agent.get.");
      const { tone: _tone, skill: _skill, instructions: _instructions, expiresAt: _expiresAt, contacts: _contacts, rules: _rules, welcome: _welcome, relatedSpaces: _related, admitGroups: _admit, ...rest } = current;
      const tone = toneOf(input.tone, current.tone);
      const skill = chosenSkill === undefined ? current.skill : chosenSkill || undefined;
      const next = {
        ...rest, agent: identity, duties: duties(input.duties, current.duties), sources, ...(tone ? { tone } : {}), ...(skill ? { skill } : {}), ...(chosenInstructions ? { instructions: chosenInstructions } : {}),
        ...(contacts.length ? { contacts } : {}),
        ...(rules.length ? { rules } : {}), ...(welcome ? { welcome } : {}), ...(relatedSpaces.length ? { relatedSpaces } : {}), ...(admitGroups.length ? { admitGroups } : {}),
        ...(renewed.expiresAt !== undefined ? { expiresAt: renewed.expiresAt } : {}), revision: current.revision + 1, changedAt: now(),
      };
      await store.putSpaceAgent(next);
      await events?.publish(context, "chat.agent.updated", { conversation: conversation.id, agent: current.agent.id, by: context.actor.id, revision: next.revision }, { subject: conversation.id });
      return next;
    });
    await deps.onChanged?.(workspace, conversation.id).catch((error) => deps.log?.(error));
    return { agent: await viewOf(context, record, true, renewed), delegation: renewed };
  }

  async function setMode(input: Input, context: ExecutionContext) {
    const { conversation } = await manages(context, String(input.conversation));
    const { workspace } = context;
    const mode = input.mode as SpaceAgentMode;
    const { delegation } = await reconciled(workspace, conversation.id);
    if (mode === "managed") {
      if (!(await settings.agents(workspace)).managedMode) {
        throw new WorkspaceError("forbidden", "Your organization does not let a space's agent act by itself. It acts when a member mentions it.", { detail: { resolution: "forbidden_by_policy", rule: "chat.agents.managedMode", level: "organization" } });
      }
      const actors = delegation && delegation.agent.kind === "personal" && delegation.appointedBy !== context.actor.id
        ? [context.actor.id, delegation.appointedBy] : [context.actor.id];
      for (const actorId of actors) {
        const spacePolicy = await deps.delegationPolicy?.()?.space?.(workspace, actorId);
        if (spacePolicy && !spacePolicy.managedMode) {
          throw new WorkspaceError("forbidden", spacePolicy.managedBecause ?? "Space agents may not run in managed mode here.", {
            ...(spacePolicy.managedModeRule ? { detail: { resolution: "forbidden_by_policy", rule: spacePolicy.managedModeRule.key, level: spacePolicy.managedModeRule.level } } : {}),
            retryable: false,
          });
        }
      }
    }
    const record = await repository.atomically(workspace, async (store) => {
      const current = await store.spaceAgent(workspace, conversation.id);
      if (!appointed(current) || !delegation || current.delegation !== delegation.id) throw noAgent();
      if (current.mode === mode) return { ...current, changed: false };
      const next = { ...current, mode, revision: current.revision + 1, changedAt: now() };
      await store.putSpaceAgent(next);
      // Everyone in the space is told when its agent starts or stops acting by itself (AGH-203).
      await notice(store, context, conversation.id, noticeOf(mode, current.agent, context.actor.id));
      await events?.publish(context, "chat.agent.mode.changed", { conversation: conversation.id, agent: current.agent.id, by: context.actor.id, mode }, { subject: conversation.id });
      return { ...next, changed: true };
    });
    // Turned off, what the agent was doing unprompted is cancelled; what it was asked by a mention goes on.
    if (record.changed && mode === "mentioned") await deps.runs()?.cancel?.(workspace, delegation!.id, "managed").catch((error) => deps.log?.(error));
    if (record.changed) await deps.onChanged?.(workspace, conversation.id).catch((error) => deps.log?.(error));
    const { changed: _changed, ...stored } = record;
    return { agent: await viewOf(context, stored, true, delegation!), delegation: delegation! };
  }

  async function stop(input: Input, context: ExecutionContext) {
    const { workspace } = context;
    const id = String(input.conversation);
    inPerson(context, "stop");
    // An administrator stops an agent in a space they are not in; everyone else is a manager of it or its appointer.
    const administrator = context.actor.kind === "person" && administers(context.role);
    const entry = await repository.conversationMembership(workspace, id, context.actor.id);
    const member = entry && !entry.conversation.deletedAt && entry.member.state === "active" ? entry.member : undefined;
    if (!member && !administrator) throw new WorkspaceError("not_found", "There is no such conversation, or you are not in it.");
    const record = await repository.spaceAgent(workspace, id);
    if (!appointed(record)) throw noAgent();
    if (!administrator && (record.agent.kind !== "personal" || record.appointedBy !== context.actor.id) && !(member?.role === "manager" && context.role !== "guest")) {
      throw forbidden("Only the agent's appointer, a manager of the space or an administrator ends its appointment.");
    }
    const ended = await keeper().end(context, record.delegation, "stopped");
    await settle({ ...ended, ended: ended.ended ?? "stopped", endedBy: ended.endedBy ?? context.actor.id }, context);
    return { delegation: ended };
  }

  const capability = (definition: (typeof spaceAgentCapabilities)[keyof typeof spaceAgentCapabilities], run: (input: Input, context: ExecutionContext) => unknown): Capability<Input> => ({ definition, run });
  const capabilities: Capability<Input>[] = [
    capability(spaceAgentCapabilities.appoint, appoint), capability(spaceAgentCapabilities.get, get), capability(spaceAgentCapabilities.update, update),
    capability(spaceAgentCapabilities.mode, setMode), capability(spaceAgentCapabilities.stop, stop),
  ];

  // ---------------------------------------------------------------------------------------------------------------
  // The appointment's own run.

  /**
   * The agent a call posts as, when the call is the space agent's under its appointment: the delegations say the
   * call is covered, by the run's mark or its binding, and the context names this space's agent. Any other run of the
   * same agent, a private conversation or a mail run, is not, and posts as it always did (design, section 5). A call
   * in an appointment's run that no appointment covers, because it ended or is another space's or another agent's,
   * is refused here as the pipeline refuses it: Chat does not depend on who asked first.
   */
  async function posting(context: ExecutionContext, conversation: string, capability = "chat.message.send", extra?: Record<string, unknown>) {
    if (!namesAgent(context)) return undefined;
    const answer = await delegations()?.rule(context, { id: capability }, { conversation, ...(extra ?? {}) });
    if (!answer) return undefined;
    const refuse = () => forbidden("No appointment in force covers this post: the agent's appointment ended, or is for another space or another agent. Nothing is posted.");
    if (answer.ruling === "never" || !answer.delegation) throw refuse();
    const record = await repository.spaceAgent(context.workspace, conversation);
    if (!appointed(record) || record.delegation !== answer.delegation.id) throw refuse();
    const { agent } = record;
    const own = agent.kind === "personal" ? context.actor.kind === "person" && context.actor.id === agent.person && context.actor.agent?.id === agent.id
      : context.actor.kind === "service" && context.actor.id === agent.id;
    if (!own || !await enabled(context.workspace)) throw refuse();
    return { record, delegation: answer.delegation, ruling: answer.ruling };
  }

  /**
   * Posts as the space's agent, reading the appointment again right before the message is taken (AGH-004).
   * `cardsAsReader` is set for Chat's own public posts (`chat.agent.answer`, `chat.agent.digest`) whose file cards
   * were already checked for every member of the space and are resolved as the member the agent reads as.
   */
  async function post(context: ExecutionContext, input: Input, under: NonNullable<Awaited<ReturnType<typeof posting>>>, check?: () => Promise<void>, cardsAsReader = false, sharer?: ExecutionContext) {
    const { record } = under;
    const { workspace } = context;
    const face = await faceOf(workspace, record.agent);
    const reader = record.agent.kind !== "personal" ? record.agent.id : record.agent.person ?? record.appointedBy!;
    return chat.sendAsAgent(context, input as never, {
      id: record.agent.id, name: displayName(context, record.agent), reader, ...(face ? { face } : {}), ...(record.agent.kind === "organization" ? { organization: true as const } : {}),
      ...(record.agent.kind !== "personal" ? { space: record.delegation } : {}),
      ...(cardsAsReader ? { cardsAsReader: true as const } : {}),
    }, async () => {
      const current = await repository.spaceAgent(workspace, record.conversation);
      const live = current?.delegation === record.delegation ? await inForce(workspace, record.conversation) : undefined;
      if (live?.id !== record.delegation || !await enabled(workspace)) throw forbidden("The agent's appointment to this space ended. Nothing is posted.");
      await check?.();
    }, sharer);
  }

  /**
   * A member's message mentions the space's agent (AGH-202): the agent is woken for it, in its thread, whichever
   * mode it is in. Only a person's picked mention wakes it (CHAT-011): what an agent or an app posted starts nothing
   * (AGH-027), and a message it already answered is not answered twice when its event is delivered again.
   */
  async function mentioned(event: EventEnvelope) {
    if (event.actorkind !== undefined && event.actorkind !== "person") return;
    const { mention, author } = event.data as MentionCreated;
    if (mention.kind !== "agent" || author.kind !== "person" || mention.anchor?.kind !== "message" || mention.resource.type !== CONVERSATION) return;
    const { workspace } = event;
    const record = await repository.spaceAgent(workspace, mention.resource.id);
    if (!appointed(record) || record.agent.id !== mention.id) return;
    const runs = deps.runs();
    if (!runs) return;
    const conversation = await repository.conversation(workspace, record.conversation);
    const message = await repository.message(workspace, mention.anchor.id);
    if (!conversation || conversation.deletedAt || conversation.kind !== "space" || conversation.encrypted) return;
    if (!message || message.conversation !== conversation.id || message.app || message.notice || message.removedAt || message.sender !== author.id) return;
    const writer = await repository.member(workspace, conversation.id, author.id);
    if (writer?.state !== "active") return;
    const why = await lapsed(workspace, conversation.id, record.appointedBy!, record.agent);
    if (why) return end(workspace, conversation.id, why, event.id);
    const { delegation } = await reconciled(workspace, conversation.id).catch((error) => { deps.log?.(error); return { delegation: undefined }; });
    if (!delegation || delegation.id !== record.delegation) return;
    const thread = message.thread || message.id;
    const later = await repository.timeline(workspace, conversation.id, { thread, from: 0, after: message.position, limit: 50, order: "asc" });
    if (later.some((entry) => entry.app && entry.sender === record.agent.id)) return;
    const context = await runContext(workspace, record.agent, record.appointedBy!, event);
    if (!context) return;
    const wake: SpaceAgentWake = {
      delegation, space: {
        conversation: conversation.id, mode: record.mode, duties: record.duties, sources: record.sources,
        ...(record.tone ? { tone: record.tone } : {}), ...(record.skill ? { skill: record.skill } : {}), ...(record.instructions ? { instructions: record.instructions } : {}),
      },
      reason: "mentioned", message: message.id, thread, author: author.id,
    };
    await runs.wake(withAppointment(context, delegation), wake, (run) => keeper().bind(delegation.id, { run }));
  }

  /**
   * Wakes the space's agent for a message by managed mode's rules (CA2), as a mention does: the appointment read as in
   * force, the run marked and bound. Answers whether a run was started.
   */
  async function wakeFor(workspace: string, conversation: string, message: string, cause: Pick<EventEnvelope, "id" | "correlationid">): Promise<boolean> {
    const record = await repository.spaceAgent(workspace, conversation);
    const runs = deps.runs();
    if (!appointed(record) || record.mode !== "managed" || !runs) return false;
    const why = await lapsed(workspace, conversation, record.appointedBy!, record.agent);
    if (why) { await end(workspace, conversation, why, cause.id); return false; }
    const { delegation } = await reconciled(workspace, conversation).catch((error) => { deps.log?.(error); return { delegation: undefined }; });
    const stored = await repository.message(workspace, message);
    if (!delegation || delegation.id !== record.delegation || !stored || stored.conversation !== conversation) return false;
    const context = await runContext(workspace, record.agent, record.appointedBy!, cause);
    if (!context) return false;
    await runs.wake(withAppointment(context, delegation), {
      delegation, space: {
        conversation, mode: record.mode, duties: record.duties, sources: record.sources,
        ...(record.tone ? { tone: record.tone } : {}), ...(record.skill ? { skill: record.skill } : {}), ...(record.instructions ? { instructions: record.instructions } : {}),
      },
      reason: "managed", message, thread: stored.thread || stored.id, author: stored.sender,
    }, (run) => keeper().bind(delegation.id, { run }));
    return true;
  }

  /**
   * The context of one of the agent's duties done by Chat itself (CA5: a digest, a thread's conclusion): the
   * appointment read as in force, the context marked with it and a run bound to it, as a wake's is, so that the
   * pipeline checks the act against the delegation and the audit keeps its grant id. `undefined` where the space has
   * no agent in force now.
   */
  async function underAppointment(workspace: string, conversation: string, cause: Pick<EventEnvelope, "id" | "correlationid">) {
    const record = await repository.spaceAgent(workspace, conversation);
    if (!appointed(record)) return undefined;
    const why = await lapsed(workspace, conversation, record.appointedBy!, record.agent);
    if (why) { await end(workspace, conversation, why, cause.id); return undefined; }
    const delegation = await inForce(workspace, conversation).catch(() => undefined);
    if (!delegation || delegation.id !== record.delegation) return undefined;
    const context = await runContext(workspace, record.agent, record.appointedBy!, cause);
    if (!context) return undefined;
    const run = `chat.duty:${randomUUID()}`;
    await keeper().bind(delegation.id, { run });
    return { context: withAppointment({ ...context, correlationId: run }, delegation), record };
  }

  /** The context of the agent's run: its person with the agent named on the actor, or the organization's service account. */
  async function runContext(workspace: string, agent: DelegatedAgent, appointedBy: string, cause: Pick<EventEnvelope, "id" | "correlationid">): Promise<ExecutionContext | undefined> {
    const chain = { requestId: randomUUID(), correlationId: cause.correlationid || cause.id, causationId: cause.id };
    if (!await enabled(workspace)) return undefined;
    if (agent.kind !== "personal") return { workspace, actor: { id: agent.id, name: agent.name, kind: "service" }, scopes: ["read", "write"], channel: "automation", ...chain };
    const person = agent.person ?? appointedBy;
    const role = (await chat.rolesOf(workspace, [person])).get(person);
    if (!role) return undefined;
    const [profile] = await deps.memberships?.people(workspace, [person]) ?? [];
    const name = profile?.name ?? person;
    return {
      workspace, role, actor: { id: person, name, kind: "person", agent: { id: agent.id, name: agentLabel(agent.name, name), onItsOwn: true } },
      scopes: ["read", "write"], channel: "automation", ...chain,
    };
  }

  /** What happened to the space or its members that an appointment does not outlive (AGH-004). */
  async function placeChanged(event: EventEnvelope) {
    const data = event.data as { conversation: string; user?: string; role?: string };
    if (event.type === "chat.conversation.deleted") return end(event.workspace, data.conversation, "place_ended", event.id);
    const record = await repository.spaceAgent(event.workspace, data.conversation);
    if (!appointed(record) || record.agent.kind !== "personal" || record.appointedBy !== data.user) return;
    if (event.type === "chat.member.removed" || (event.type === "chat.member.changed" && data.role !== "manager")) await end(event.workspace, data.conversation, "appointer_left", event.id);
  }

  /**
   * Someone left the organization or was suspended (AGH-004): every personal appointment in a space ends, whether or
   * not the keeper or the space's own events said so first, since a suspended member leaves no space.
   */
  async function appointerLeft(workspace: string, user: string, cause?: string) {
    for (const record of await repository.spaceAgentsAppointedBy(workspace, user)) {
      if (record.agent?.kind === "personal") await end(workspace, record.conversation, "appointer_left", cause);
    }
  }

  /** The organization took the space back from its agent: the agent no longer acts there. */
  async function withdrawn(workspace: string, conversation: string, account: string, cause?: string) {
    const record = await repository.spaceAgent(workspace, conversation);
    if (appointed(record) && record.agent.kind === "organization" && record.agent.id === account) await end(workspace, conversation, "removed", cause);
  }

  async function currentReader(workspace: string, conversation: string, delegation: string) {
    if (!await enabled(workspace)) return false;
    const current = await inForce(workspace, conversation);
    if (!current || current.id !== delegation || current.agent.kind === "personal") return false;
    return current.agent.kind === "space" || Boolean(await organizationAgent(workspace, conversation, current.agent.id));
  }

  const active = async (workspace: string, record: StoredSpaceAgent & { delegation: string }) =>
    await enabled(workspace) && await standing(workspace, record);

  return { capabilities, events: spaceAgentEvents, shown, named, mentionNames, availability, currentReader, standing: active, posting, post, mentioned, placeChanged, appointerLeft, withdrawn, managers: managersOf, wakeFor, underAppointment, link: () => { delegations(); } };
}

export type SpaceAgents = ReturnType<typeof spaceAgents>;
export type { StoredMember };
