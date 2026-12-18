import { randomUUID } from "node:crypto";
import {
  activityStateOf, activityTaskOf, activityTaskSchema, agentListSchema, agentViewSchema, activityStepSchema, refused,
  type ActivitySource, type ActivitySourceKind, type ActivityStep, type ActivityTask, type AgentItemView, type AgentList, type AgentRef, type AgentRuleView, type AgentView,
} from "@open-workspace/core/agent-activity";
import { delegationPlaces, type AgentDelegation, type DelegationPlaceType } from "@open-workspace/core/agent-delegation";
import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { resolutions, WorkspaceError, type ErrorCode, type Resolution } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AgentWorkNote, InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import { defaultAgentPolicy, type AgentAccount } from "@open-workspace/server-core/agents";
import { noteAudit, type AuditRecord, type AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Mentionable } from "@open-workspace/server-core/mentionable";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { inverseCall, reversibleAct } from "@open-workspace/server-core/undo";
import type { OwnAgentAccounts } from "./agents.ts";
import type { AppClient, AppsRepository, TerminalTrust } from "./apps-repository.ts";
import type { ConfigReader } from "@open-workspace/server-core/config/service";
import { heldUntil, mayBeTrusted, trustLongest } from "./trust.ts";

/*
 * "My agents" (AP4; AGP-003, AGP-040 to AGP-044; decision 0069, item 7): each person's agents, what each may do and
 * what each did. It is the identity module's, so it is there without Copilot, without a model and for one person.
 *
 * Permissions are the grants identity keeps (grants.ts) and, for the person's own Workspace Agent, its account here
 * with its pause. Activity is read from the audit record, which the pipeline writes for every command and every call
 * refused, and from the tasks; nothing is logged a second time. A task is the audit's `task`, a step is one operation
 * with every record of it, and the grant is the one the record names, so the person's page and the administrators'
 * audit show the same three ids (AGP-044). What the audit cannot say, why the inside agent started and what waits for
 * its person, the module that runs it adds through `InsideAgentFeed`, when there is one.
 *
 * What a record names opens only under the reader's access now: a resource's name is read as the reader, through the
 * catalog, and left out when that is refused. No input, output or credential is ever in a record.
 */

export const AGENT_RESOURCE = "identity.agent";
export const ACTIVITY_RESOURCE = "identity.activity";
const UNDO = "identity.activity.undo";
/** How many audit records one page of tasks is looked for in, and the most one task's steps are read from. */
const SCAN = 300;
const TASK_RECORDS = 500;

const id = { type: "string", minLength: 1 } as const;
const event = (type: string, resource: string, description: string, required: string[], properties: Record<string, unknown>): EventDefinition =>
  ({ type, version: 1, resource, description, data: { type: "object", required, properties } });
export const myAgentEvents: EventDefinition[] = [
  event("identity.agent.paused", AGENT_RESOURCE, "A person paused their own Workspace Agent in My agents: it does nothing until they resume it. Its history stays readable.",
    ["agent", "person"], { agent: { ...id, description: "The agent's account." }, person: id }),
  event("identity.agent.resumed", AGENT_RESOURCE, "A person let their paused Workspace Agent work again.", ["agent", "person"], { agent: { ...id, description: "The agent's account." }, person: id }),
  event("identity.activity.undone", ACTIVITY_RESOURCE, "A person undid one act of an agent of theirs from My agents, by the undo its capability declares. Read it with identity.activity.list.",
    ["operation", "task", "capability"], { operation: { ...id, description: "The operation undone, shared with the audit." }, task: id, capability: { ...id, description: "The capability that was undone." }, by: { ...id, description: "The capability that undid it." },
      resource: { type: "object", required: ["type", "id"], properties: { type: id, id }, description: "What the undone act had made or changed." } }),
];

export interface MyAgentsOptions {
  checkSharedActivity?: (context: ExecutionContext, id: string) => Promise<void>;
  registry: CapabilityRegistry;
  audit?: AuditRepository;
  apps?: AppsRepository;
  agents: Pick<OwnAgentAccounts, "forPerson" | "pause">;
  memberships: Memberships;
  serviceAccounts: ServiceAccounts;
  tasks?: Tasks;
  events?: Events;
  /** Looked up at each call: the module that runs the inside agent starts after this one, and may be absent. */
  feed(): InsideAgentFeed | undefined;
  /** Admitted outside agents, so a task-only connector shows its reviewed name rather than its id (AGP-087). */
  mentionable?(): Mentionable | undefined;
  /** The settings, for the organization's longest trust in a terminal, which cuts the trust shown (trust.ts). */
  configuration?: ConfigReader;
  /** Appointments to places (AX1, AX6): attribution, place activity filtering, and authorized undo. */
  delegations?: {
    get(workspace: string, id: string): Promise<AgentDelegation | undefined>;
    atPlace(workspace: string, place: { type: DelegationPlaceType; id: string }): Promise<AgentDelegation[]>;
    placeName(delegation: AgentDelegation, reader: ExecutionContext): Promise<string | undefined>;
    mayReadPlace(delegation: AgentDelegation, reader: ExecutionContext): Promise<boolean>;
  };
  now?(): number;
}

const firstSentence = (text: string) => (/^.*?[.!?](?=\s|$)/s.exec(text.trim())?.[0] ?? text.trim()).replace(/\s+/g, " ").slice(0, 200);
const driveKind = (kind: string) => kind === "drive.file" || kind === "drive.folder";
const gone = (error: unknown) => error instanceof WorkspaceError && ["not_found", "forbidden", "not_enabled", "unsupported", "unavailable", "not_configured"].includes(error.code);

/** The rules that hold where no module keeps any: the pipeline's own defaults, by a capability's effect. */
async function defaultRules(context: ExecutionContext): Promise<AgentRuleView[]> {
  const labels = { none: "Reading", write: "Changes in the workspace", external: "Acts that reach outside the workspace", destructive: "Acts that cannot be undone" } as const;
  return Promise.all((Object.keys(labels) as (keyof typeof labels)[]).map(async (effect) => {
    const { decision, rule } = await defaultAgentPolicy.decide(context, { id: "", effect });
    return { key: rule.key, label: labels[effect], value: decision, level: rule.level };
  }));
}

/** Whose activity a call reads: the records of one actor, made through one agent or through any. */
interface Scope { actor: string; agent: string | true; notes: boolean }

export function myAgents(options: MyAgentsOptions) {
  const { registry, audit, apps, agents, memberships, serviceAccounts, tasks, events } = options;
  const now = options.now ?? Date.now;

  function personOnly(context: ExecutionContext, what: string) {
    // What a person's agents may do, and taking it back, is the person's own to decide: never an agent's or an app's.
    if (context.delegation || context.actor.kind !== "person" || context.actor.agent) throw new WorkspaceError("forbidden", `Only a person themselves can ${what}.`, { detail: { resolution: "sign_in" } });
    return context.actor.id;
  }

  /** Until when the person trusts a terminal of the app now, as its tokens' calls are trusted (trust.ts). */
  async function trustShown(client: AppClient, trust: TerminalTrust | undefined, workspace: string): Promise<{ trustedUntil?: number }> {
    if (!trust || !mayBeTrusted(client)) return {};
    const until = heldUntil(trust, await trustLongest(options.configuration, workspace), now());
    return until ? { trustedUntil: until } : {};
  }

  /** The names of the Drive files and folders among these that the reader may see now, read as the reader. */
  async function visibleNames(context: ExecutionContext, refs: { kind: string; id?: string }[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (!refs.some((ref) => ref.id && driveKind(ref.kind))) return names;
    try {
      // The reader's own list is the check: what it leaves out is not named, whatever a record says of it.
      const { idempotencyKey: _key, operationId: _operation, ...asReader } = context;
      const visible = await registry.execute("drive.file.list", {}, { ...asReader, requestId: randomUUID(), causationId: context.requestId }) as { id: string; name: string }[];
      for (const file of visible) names.set(file.id, file.name);
    } catch (error) {
      if (!gone(error)) throw error;
    }
    return names;
  }

  /**
   * The name of something this module knows the person may see, wherever its grant is: an organization they belong to,
   * by its name, and their own agent there, by its. Drive's names are read as the reader instead (`visibleNames`).
   */
  async function ownName(person: string, organizations: { id: string; name: string }[], workspace: string, kind: string, id: string | undefined) {
    if (!id) return undefined;
    if (kind === "organization.organization") return organizations.find((entry) => entry.id === id)?.name;
    if (kind === "copilot.agent" || kind === AGENT_RESOURCE) {
      const account = await agents.forPerson(workspace, person).catch(() => undefined);
      return account?.id === id ? account.name : undefined;
    }
    return undefined;
  }

  async function faceOf(workspace: string, person: string, id: string) {
    const profile = await options.feed()?.identity?.(workspace, person).catch(() => undefined);
    return profile?.id === id ? profile.face : undefined;
  }

  /** Reviewed display name for a task-only outside agent connector when still admitted in Chat (AGP-087). */
  async function connectorName(workspace: string, person: string, id: string) {
    return (await options.mentionable?.()?.get(workspace, person, "chat", id).catch(() => undefined))?.name;
  }

  async function insideView(account: AgentAccount, workspaceName: string | undefined): Promise<AgentView> {
    const face = await faceOf(account.workspace, account.person, account.id);
    return {
      kind: "inside", id: account.id, name: account.name, ...(face && { face }), workspace: account.workspace, ...(workspaceName ? { workspaceName } : {}),
      state: account.pausedAt !== undefined ? "paused" : account.active ? "active" : "suspended", ...(account.pausedAt !== undefined ? { pausedAt: account.pausedAt } : {}), pausable: true, items: [],
    };
  }

  async function list(context: ExecutionContext): Promise<AgentList> {
    const person = personOnly(context, "see which agents act for them");
    const found: AgentView[] = [];
    const organizations = await memberships.of(person);
    const feed = options.feed();
    // Where its work stands is said for the organization the person works in now: the feed answers for a context.
    const working = await feed?.work(context).catch(() => undefined);
    const work = working && { state: working.state, reason: working.reason };
    for (const organization of organizations) {
      const account = await agents.forPerson(organization.id, person);
      if (!account) continue;
      const view = await insideView(account, organization.name);
      found.push(work && organization.id === context.workspace ? { ...view, work } : view);
    }
    // A workspace without accounts keeps none of the agent's either: whoever runs it says it is there. It cannot be
    // paused here, since there is no account to keep the pause.
    if (working?.agent && !found.some((entry) => entry.workspace === context.workspace)) {
      const organization = organizations.find((entry) => entry.id === context.workspace);
      const face = await faceOf(context.workspace, person, working.agent.id);
      found.push({ kind: "inside", id: working.agent.id, name: working.agent.name, ...(face && { face }), workspace: context.workspace, ...(organization ? { workspaceName: organization.name } : {}), state: "active", items: [], work: work! });
    }
    const granted = apps ? await apps.grantsOf(person) : [];
    const items = new Map<string, AgentItemView[]>();
    for (const { grant } of granted) items.set(grant.id, await apps!.grantItems(grant.id));
    const here = [...items.values()].flat();
    const names = await visibleNames(context, granted.filter(({ grant }) => grant.workspace === context.workspace).flatMap(({ grant }) => items.get(grant.id)!.map((item) => item.resource)));
    const granters = new Map((await memberships.people(context.workspace, [...new Set(here.map((item) => item.grantedBy))])).map((entry) => [entry.id, entry.name]));
    // Every organization's grants are listed, each under its organization's name (AGP-040, AGF-030). Only the
    // organization the person works in now can change them: the grant's items are managed in their own organization.
    for (const { grant, client, workspaceName, trust } of granted) {
      const signIn = Boolean(await apps!.ssoApp(client.id));
      const organizationName = workspaceName ?? organizations.find((entry) => entry.id === grant.workspace)?.name;
      const displayName = client.taskOnly ? (await connectorName(grant.workspace, person, client.id)) ?? client.name : client.name;
      found.push({
        kind: "app", id: client.id, name: displayName, workspace: grant.workspace, ...(organizationName ? { workspaceName: organizationName } : {}), ...(client.uri ? { uri: client.uri } : {}),
        grant: grant.id, scopes: grant.scopes, ...(signIn ? { signIn } : {}), grantedAt: grant.createdAt, ...(grant.usedAt ? { usedAt: grant.usedAt } : {}),
        ...await trustShown(client, trust, grant.workspace), state: "active",
        items: await Promise.all(items.get(grant.id)!.map(async (item) => {
          const name = (grant.workspace === context.workspace && item.resource.id ? names.get(item.resource.id) : undefined)
            ?? await ownName(person, organizations, grant.workspace, item.resource.kind, item.resource.id);
          const by = item.grantedBy === person ? context.actor.name : granters.get(item.grantedBy);
          return { ...item, ...(name ? { resourceName: name } : {}), ...(by ? { grantedByName: by } : {}) };
        })),
      });
    }
    const rules = await feed?.rules(context).catch(() => undefined) ?? await defaultRules(context);
    return { agents: found, rules };
  }

  async function pause(context: ExecutionContext, paused: boolean): Promise<AgentView> {
    const person = personOnly(context, paused ? "pause their agent" : "resume their agent");
    const before = await agents.forPerson(context.workspace, person);
    if (!before) throw new WorkspaceError("not_found", "No account is kept here of a Workspace Agent of yours, so there is none to pause: it is made at your first use of it, where the workspace has accounts.");
    const after = await agents.pause(context.workspace, person, paused) ?? before;
    if ((before.pausedAt !== undefined) !== paused) {
      await events?.publish(context, paused ? "identity.agent.paused" : "identity.agent.resumed", { agent: after.id, person }, { subject: after.id });
    }
    const organization = (await memberships.of(person)).find((entry) => entry.id === context.workspace);
    return insideView(after, organization?.name);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Activity, from the audit record.

  function agentOf(record: AuditRecord): AgentRef {
    if (record.actor.agent && !record.delegation) return { kind: "inside", id: record.actor.agent.id, name: record.actor.agent.name };
    if (record.actor.kind === "service") return { kind: "service", id: record.actor.id, name: record.actor.name };
    if (record.delegation) return { kind: "app", id: record.delegation.client, name: record.delegation.name };
    return { kind: "inside", id: record.actor.id, name: record.actor.name };
  }

  const fromNote: Record<string, ActivitySourceKind> = { schedule: "schedule", event: "event", routine: "routine", flow: "flow", person: "copilot", conversation: "copilot" };
  function sourceOf(ordered: AuditRecord[], agent: AgentRef, note: AgentWorkNote | undefined): ActivitySource {
    if (note) return { kind: fromNote[note.source.kind] ?? "copilot", ...(note.source.name ? { name: note.source.name } : {}) };
    if (ordered.some((record) => record.delegation?.task || record.capability === "automation.mentiontask.dispatch"
      || (record.taskId !== undefined && record.correlationId === `copilot.run:${record.taskId}`))) return { kind: "mention" };
    if (agent.kind === "inside") return { kind: "copilot" };
    return { kind: ordered[0]?.channel ?? "http" };
  }

  /** The step a note is, when it is about no call the audit recorded. */
  function noteStep(note: AgentWorkNote): ActivityStep {
    return {
      id: note.id, operation: note.id, at: note.at, ...(note.capability ? { capability: note.capability } : {}), title: note.title, acts: [], outcome: note.outcome,
      ...(note.reason ? { reason: note.reason } : {}), ...(note.rule ? { rule: note.rule } : {}), ...(note.request ? { request: note.request } : {}),
      ...(note.resource ? { resource: note.resource } : {}), ...(note.sources?.length ? { sources: note.sources } : {}),
      ...(note.skill ? { skill: note.skill } : {}), channel: "automation", attempts: 1, records: [],
      undo: { available: false, reason: "No capability was called, so there is nothing to undo." },
    };
  }

  /** One task from every record of it and the notes about it. `undone` says which operations were undone, and when. */
  async function taskOf(context: ExecutionContext, task: string, records: AuditRecord[], notes: AgentWorkNote[], undone: Map<string, number>, definitions: Map<string, CapabilityDefinition>): Promise<ActivityTask> {
    const ordered = [...records].reverse();
    const first = ordered[0];
    const rawAgent: AgentRef = first ? agentOf(first) : { kind: "inside", id: "", name: "" };
    const resolvedName = rawAgent.kind === "app" && rawAgent.name === rawAgent.id
      ? await connectorName(context.workspace, context.actor.id, rawAgent.id)
      : undefined;
    const agent: AgentRef = resolvedName ? { ...rawAgent, name: resolvedName } : rawAgent;
    const byRequest = new Map(notes.flatMap((note) => note.requestId ? [[note.requestId, note] as const] : []));
    const operations = new Map<string, AuditRecord[]>();
    for (const record of ordered) {
      const key = record.operationId ?? record.id;
      operations.set(key, [...operations.get(key) ?? [], record]);
    }
    const steps: ActivityStep[] = [];
    const matched = new Set<string>();
    for (const [operation, attempts] of operations) {
      // What ran says how it ended; a record that only queued it says so when nothing ran yet.
      const ran = attempts.filter((record) => !record.operation?.queued);
      // An act that was done stays done, whatever a retry of it was answered afterwards: the attempt that did it says
      // what it made.
      const latest = ran.find((record) => record.outcome === "done") ?? (ran.length ? ran : attempts)[(ran.length ? ran : attempts).length - 1];
      const note = attempts.map((record) => byRequest.get(record.requestId)).find(Boolean);
      if (note) matched.add(note.id);
      const detail = latest.operation ?? {};
      const definition = definitions.get(latest.capability);
      const acts = detail.acts ?? [];
      const queuedTask = attempts.map((record) => record.operation?.queued).find(Boolean) ?? (latest.taskId && latest.taskId !== latest.delegation?.task ? latest.taskId : undefined);
      const queued = queuedTask ? { task: queuedTask, state: (await tasks?.get(queuedTask).catch(() => undefined))?.state } : undefined;
      const code = latest.outcome === "done" ? undefined : latest.outcome as ErrorCode;
      const request = detail.refusal?.request ?? note?.request;
      const outcome: ActivityStep["outcome"] = !code ? "done" : note?.outcome === "waiting" || (detail.refusal?.request && !note) ? "waiting" : refused(code) ? "refused" : "failed";
      // The declaration as it stands now says how the act is undone; the record says what the act was.
      const declared = acts.map((act) => ({ ...act, undo: definition?.acts.find((each) => each.act === act.act && each.resource === act.resource)?.undo }));
      const reversible = reversibleAct(declared);
      const bound = inverseCall(reversible, reversible?.undo ? definitions.get(reversible.undo) : undefined, detail.resource);
      const undoneAt = undone.get(operation);
      const undo: ActivityStep["undo"] = outcome !== "done" ? { available: false, reason: "Nothing was done." }
        : undoneAt !== undefined ? { available: false, capability: reversible?.undo, undoneAt, reason: "It was undone." }
        : "inverse" in bound ? { available: true, capability: bound.inverse.capability } : { available: false, reason: bound.reason };
      const resolution = resolutions.find((each) => each === detail.refusal?.resolution) as Resolution | undefined;
      steps.push({
        id: latest.id, operation, at: latest.at, capability: latest.capability, title: note?.title ?? firstSentence(definition?.description ?? latest.capability), acts,
        ...(detail.reaches?.length ? { reaches: detail.reaches } : {}), outcome, ...(code ? { code } : {}), ...(resolution ? { resolution } : {}),
        ...(note?.reason ? { reason: note.reason } : {}), ...(detail.rule ?? note?.rule ? { rule: { key: (detail.rule ?? note!.rule!).key, level: (detail.rule ?? note!.rule!).level } } : {}),
        ...(detail.trusted ? { trusted: true } : {}),
        ...(request ? { request } : {}), ...(detail.resource ?? note?.resource ? { resource: detail.resource ?? note!.resource! } : {}),
        ...(detail.resourceRevision !== undefined ? { revision: detail.resourceRevision } : {}), ...(note?.sources?.length ? { sources: note.sources } : {}), ...(detail.recipients?.length ? { recipients: detail.recipients } : {}),
        ...(detail.connection ? { outside: detail.connection } : {}),
        ...(latest.delegation
          ? { grant: { id: latest.delegation.grant, items: [...new Set(attempts.flatMap((record) => record.grantItems ?? []))] } }
          : detail.appointment ? { grant: { id: detail.appointment, items: [] } } : {}),
        channel: latest.channel, ...(queued ? { queued: { task: queued.task, ...(queued.state ? { state: queued.state } : {}) } } : {}),
        attempts: Math.max(ran.length, 1), records: attempts.map((record) => record.id),
        ...(note?.skill ? { skill: note.skill } : {}), undo,
      });
    }
    for (const note of notes) if (!matched.has(note.id) && !note.requestId) steps.push(noteStep(note));
    steps.sort((left, right) => left.at - right.at);
    const names = await visibleNames(context, steps.flatMap((step) => step.resource ? [{ kind: step.resource.type, id: step.resource.id }] : []));
    const organizations = steps.some((step) => step.resource && !names.has(step.resource.id)) ? await memberships.of(context.actor.id).catch(() => []) : [];
    for (const step of steps) {
      if (!step.resource || step.resource.workspace !== context.workspace) continue;
      const name = names.get(step.resource.id) ?? await ownName(context.actor.id, organizations, context.workspace, step.resource.type, step.resource.id);
      if (name) step.resource = { ...step.resource, name };
    }
    const starter = first?.actor ?? context.actor;
    const skill = notes.find((entry) => entry.skill)?.skill ?? steps.find((step) => step.skill)?.skill;
    const appointmentId = ordered.map((record) => record.operation?.appointment).find(Boolean);
    let place: ActivityTask["place"];
    if (appointmentId && options.delegations) {
      const delegation = await options.delegations.get(context.workspace, appointmentId).catch(() => undefined);
      if (delegation) {
        const placeName = await options.delegations.placeName(delegation, context).catch(() => undefined);
        const [appointer] = await memberships.people(context.workspace, [delegation.appointedBy]).catch(() => []);
        place = {
          type: delegation.place.type,
          id: delegation.place.id,
          ...(placeName ? { name: placeName } : {}),
          delegation: delegation.id,
          appointedBy: { id: delegation.appointedBy, name: appointer?.name ?? delegation.appointedBy },
        };
      }
    }
    return {
      id: task, workspace: context.workspace, agent, startedBy: { id: starter.id, name: starter.name, kind: starter.kind },
      for: starter.kind === "service" ? "organization" : "person", from: sourceOf(ordered, agent, notes[notes.length - 1]),
      ...(place ? { place } : {}),
      startedAt: steps[0]?.at ?? 0, endedAt: steps[steps.length - 1]?.at ?? 0, state: activityStateOf(steps),
      ...(skill ? { skill } : {}), steps,
    };
  }

  /** The operations among these that were undone, with when: the undo's own audit record says which (`undoes`). */
  async function undoneOf(context: ExecutionContext, actor: string | undefined, from: number): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    if (!audit) return found;
    for (const record of await audit.list({ workspace: context.workspace, ...(actor ? { actor } : {}), capability: UNDO, outcome: "done", from, limit: TASK_RECORDS })) {
      if (record.operation?.undoes) found.set(record.operation.undoes, record.at);
    }
    return found;
  }

  /** Activity for one appointed meeting/space or delegation, authorized for appointer, host/manager, or org admin (AGH-033, HAT-19). */
  async function placeActivity(context: ExecutionContext, input: { placeType?: DelegationPlaceType; placeId?: string; delegation?: string; task?: string; limit?: number }): Promise<{ tasks: ActivityTask[]; next?: string }> {
    if (!audit || !options.delegations) return { tasks: [] };
    personOnly(context, "read a place's agent activity");
    let matched: AgentDelegation[] = [];
    if (input.delegation) {
      const found = await options.delegations.get(context.workspace, input.delegation);
      if (found) matched = [found];
    } else if (input.placeType && input.placeId) {
      matched = await options.delegations.atPlace(context.workspace, { type: input.placeType, id: input.placeId });
    }
    if (!matched.length) return { tasks: [] };
    const permitted: AgentDelegation[] = [];
    for (const delegation of matched) {
      if (await options.delegations.mayReadPlace(delegation, context)) permitted.push(delegation);
    }
    if (!permitted.length) throw new WorkspaceError("forbidden", "Only the appointer, a host or space manager, or an administrator may read this place's agent activity.");
    const definitions = new Map(registry.definitions().map((definition) => [definition.id, definition]));
    const allRecords: AuditRecord[] = [];
    for (const delegation of permitted) {
      const records = await audit.list({ workspace: context.workspace, grant: delegation.id, ...(input.task ? { task: input.task } : {}), limit: SCAN });
      allRecords.push(...records);
    }
    if (input.task && !allRecords.length) throw new WorkspaceError("not_found", "There is no such task for this place.");
    const byTask = new Map<string, AuditRecord[]>();
    for (const record of allRecords) {
      // Exclude undo records themselves from appearing as agent tasks (they are reflected via undoneOf).
      if (record.capability === UNDO) continue;
      const key = record.task ?? activityTaskOf(record);
      byTask.set(key, [...byTask.get(key) ?? [], record]);
    }
    const earliest = allRecords.length ? Math.min(...allRecords.map((record) => record.at)) : now();
    const undone = allRecords.length ? await undoneOf(context, undefined, earliest) : new Map<string, number>();
    const tasks = await Promise.all([...byTask].map(([task, records]) => taskOf(context, task, records, [], undone, definitions)));
    const limit = input.limit ?? 20;
    return { tasks: tasks.sort((left, right) => right.endedAt - left.endedAt).slice(0, limit) };
  }

  async function activity(context: ExecutionContext, scope: Scope, input: { task?: string; before?: string; limit?: number }): Promise<{ tasks: ActivityTask[]; next?: string }> {
    if (!audit) return { tasks: [] };
    const filter = { workspace: context.workspace, actor: scope.actor, agent: scope.agent };
    const definitions = new Map(registry.definitions().map((definition) => [definition.id, definition]));
    const feed = scope.notes ? options.feed() : undefined;
    const notesOf = async (ids: string[]) => {
      const notes = ids.length ? await feed?.notes(context.workspace, scope.actor, { tasks: ids, limit: TASK_RECORDS }).catch(() => undefined) ?? [] : [];
      const grouped = new Map<string, AgentWorkNote[]>();
      for (const note of [...notes].reverse()) grouped.set(note.task, [...grouped.get(note.task) ?? [], note]);
      return grouped;
    };
    if (input.task) {
      const records = await audit.list({ ...filter, task: input.task, limit: TASK_RECORDS });
      const notes = (await notesOf([input.task])).get(input.task) ?? [];
      if (!records.length && !notes.length) throw new WorkspaceError("not_found", "There is no such task of an agent of yours.");
      const from = Math.min(...records.map((record) => record.at), ...notes.map((note) => note.at));
      return { tasks: [await taskOf(context, input.task, records, notes, await undoneOf(context, scope.actor, from), definitions)] };
    }
    const limit = input.limit ?? 20;
    const scan = await audit.list({ ...filter, ...(input.before ? { before: input.before } : {}), limit: SCAN });
    const firstSeen = new Map<string, number>();
    scan.forEach((record, index) => { const task = record.task ?? activityTaskOf(record); if (!firstSeen.has(task)) firstSeen.set(task, index); });
    const picked: { task: string; records: AuditRecord[] }[] = [];
    let next: string | undefined;
    for (const [task, index] of firstSeen) {
      if (picked.length === limit) { next = scan[index - 1]?.id; break; }
      const records = await audit.list({ ...filter, task, limit: TASK_RECORDS });
      // A task with a record newer than this page starts at was on a page before: it is not shown twice.
      if (input.before && records[0]?.id !== scan[index].id) continue;
      picked.push({ task, records });
    }
    if (!next && scan.length === SCAN) next = scan[scan.length - 1].id;
    const notes = await notesOf(picked.map((entry) => entry.task));
    // What the agent decided without calling anything is in no audit record: its notes of this page's span are tasks too.
    const until = input.before ? scan[0]?.at : undefined;
    const since = next ? Math.min(...picked.flatMap((entry) => entry.records.map((record) => record.at))) : 0;
    const loose = new Map<string, AgentWorkNote[]>();
    if (feed && (!input.before || until !== undefined)) {
      const recent = await feed.notes(context.workspace, scope.actor, { ...(until !== undefined ? { before: until + 1 } : {}), limit: SCAN }).catch(() => []);
      for (const note of [...recent].reverse()) if (!firstSeen.has(note.task) && note.at >= since) loose.set(note.task, [...loose.get(note.task) ?? [], note]);
    }
    const earliest = Math.min(now(), ...picked.flatMap((entry) => entry.records.map((record) => record.at)));
    const undone = picked.length ? await undoneOf(context, scope.actor, earliest) : new Map<string, number>();
    // A task known from notes alone is the inside agent's own: it is named by its account.
    const own = loose.size ? await agents.forPerson(context.workspace, scope.actor).catch(() => undefined) : undefined;
    const looseAgent: AgentRef = { kind: "inside", id: own?.id ?? "", name: own?.label ?? "" };
    const found = await Promise.all([
      ...picked.map((entry) => taskOf(context, entry.task, entry.records, notes.get(entry.task) ?? [], undone, definitions)),
      ...[...loose].map(([task, about]) => taskOf(context, task, [], about, undone, definitions).then((made) => ({ ...made, agent: looseAgent }))),
    ]);
    return { tasks: found.sort((left, right) => right.endedAt - left.endedAt), ...(next ? { next } : {}) };
  }
  /** Whose activity the caller may read: their own through every agent, or an app's and a service account's own. */
  function ownScope(context: ExecutionContext, agent?: string): Scope {
    if (context.actor.agent) throw new WorkspaceError("forbidden", "An agent does not read its own activity; its person does.");
    if (context.actor.kind === "service") return { actor: context.actor.id, agent: context.actor.id, notes: false };
    if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Only a person or a program acting for one has an activity.");
    // An app reads what it did for its person and nothing of their other agents (AGP-072).
    if (context.delegation) return { actor: context.actor.id, agent: context.delegation.client, notes: false };
    return { actor: context.actor.id, agent: agent ?? true, notes: true };
  }

  async function undo(context: ExecutionContext, operation: string): Promise<ActivityStep> {
    const person = personOnly(context, "undo what an agent did");
    if (!audit) throw new WorkspaceError("unsupported", "This server keeps no audit record, so there is no activity to undo from.");
    let records = await audit.list({ workspace: context.workspace, actor: person, agent: true, operation, limit: TASK_RECORDS });
    let appointmentId: string | undefined = records.map((record) => record.operation?.appointment).find(Boolean);
    if (!records.length && options.delegations) {
      // Allow a host/co-host, space manager, appointer (for an organization agent), or org admin in person to undo an appointed agent's act (AGH-033, HAT-19).
      const candidates = await audit.list({ workspace: context.workspace, agent: true, operation, limit: TASK_RECORDS });
      const foundAppointment = candidates.map((record) => record.operation?.appointment).find(Boolean);
      if (foundAppointment) {
        const delegation = await options.delegations.get(context.workspace, foundAppointment);
        if (delegation && await options.delegations.mayReadPlace(delegation, context)) {
          records = candidates;
          appointmentId = foundAppointment;
        }
      }
    }
    if (!records.length) throw new WorkspaceError("not_found", "There is no such act of an agent of yours.");
    const task = records[0].task ?? activityTaskOf(records[0]);
    const definitions = new Map(registry.definitions().map((definition) => [definition.id, definition]));
    const undone = await undoneOf(context, appointmentId ? undefined : person, Math.min(...records.map((record) => record.at)));
    const [step] = (await taskOf(context, task, records, [], undone, definitions)).steps;
    if (step.undo.undoneAt !== undefined) throw new WorkspaceError("conflict", "That was undone already.");
    if (!step.undo.available) throw new WorkspaceError("unsupported", step.undo.reason ?? "That cannot be undone from here.");
    const latest = records.find((record) => record.id === step.id)!;
    const declared = (latest.operation?.acts ?? []).map((act) => ({ ...act, undo: definitions.get(latest.capability)?.acts.find((each) => each.act === act.act && each.resource === act.resource)?.undo }));
    const reversible = reversibleAct(declared);
    const bound = inverseCall(reversible, reversible?.undo ? definitions.get(reversible.undo) : undefined, latest.operation?.resource);
    if (!("inverse" in bound)) throw new WorkspaceError("unsupported", bound.reason);
    // The undoing is the person's own act, run with their access as it stands now, and recorded as theirs.
    const { idempotencyKey: _key, operationId: _operation, ...asPerson } = context;
    await registry.execute(bound.inverse.capability, bound.inverse.input, { ...asPerson, requestId: randomUUID(), correlationId: `identity.undo:${operation}`, causationId: context.requestId });
    noteAudit(context, { undoes: operation, ...(appointmentId ? { appointment: appointmentId } : {}), ...(latest.operation?.resource ? { resource: latest.operation.resource } : {}) });
    const about = latest.operation?.resource;
    await events?.publish(context, "identity.activity.undone", { operation, task, capability: latest.capability, by: bound.inverse.capability, ...(about ? { resource: { type: about.type, id: about.id } } : {}) }, { subject: operation });
    return { ...step, undo: { available: false, capability: bound.inverse.capability, undoneAt: now(), reason: "It was undone." } };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Capabilities.

  const base = { version: 1, module: "identity", execution: "inline", openWorld: false } as const;
  const everywhere = ["http", "mcp", "cli", "automation"] as const;
  const personsOwn = "A person decides this themselves, in My agents or through a program they use at that moment; a flow that runs later does not decide it for them.";
  const page = {
    task: { ...id, description: "One task, by its id, with every step of it." },
    before: { ...id, description: "The `next` of the page before." },
    limit: { type: "integer", minimum: 1, maximum: 50, description: "How many tasks: 20 unless given." },
  };
  const tasksOutput = {
    type: "object", required: ["tasks"],
    properties: { tasks: { type: "array", items: activityTaskSchema }, next: { type: "string", description: "Give it as `before` for the tasks before these; absent when there are no more." } },
  };
  const define = <Input>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown, authorizeCaller?: Capability["authorizeCaller"]): Capability =>
    ({ definition, run: run as Capability["run"], ...(authorizeCaller ? { authorizeCaller } : {}) });

  const capabilities: Capability[] = [
    define<Record<string, never>>({
      ...base, id: "identity.agent.list", kind: "query", effect: "none", idempotent: true, channels: everywhere, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: AGENT_RESOURCE }],
      description: "Lists the caller's agents (My agents): their own Workspace Agent in each organization they belong to, with whether it is active, paused or suspended, and every outside agent or app they connected, one entry for each organization its grant is for. Each app has its grant, its scopes, when it was granted and last used, and its items: the acts allowed, on which resource and toward whom, who granted each, when it ends, when it was last used and whether it was taken back. `rules` are the rules in effect for the caller's agents in the active organization, each with the level that set it and whether a level above locked it. Narrow or take back an item with identity.app.grant.narrow and identity.app.grant.revoke, disconnect an app with identity.app.revoke, pause the Workspace Agent with identity.agent.pause. An app signed in from a terminal its person trusts has `trustedUntil`: until then a rule that says ask first does not ask for its calls; stop trusting it with identity.app.trust.end.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: agentListSchema,
    }, (_input, context) => list(context)),
    define<Record<string, never>>({
      ...base, id: "identity.agent.pause", kind: "command", effect: "write", idempotent: true, channels: everywhere, requires: { scopes: ["write"] },
      acts: [{ act: "disable", resource: AGENT_RESOURCE }],
      description: "Pauses the caller's own Workspace Agent in the active organization: from the next call it does nothing, on its own or in a conversation, until identity.agent.resume. What it did stays readable with identity.activity.list. Answers with the agent.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: agentViewSchema,
    }, (_input, context) => pause(context, true)),
    define<Record<string, never>>({
      ...base, id: "identity.agent.resume", kind: "command", effect: "write", idempotent: true, channels: ["http", "mcp", "cli"], leftOut: { automation: personsOwn }, requires: { scopes: ["write"] },
      acts: [{ act: "resume", resource: AGENT_RESOURCE }],
      description: "Lets the caller's paused Workspace Agent work again in the active organization, from its next call. Answers with the agent.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: agentViewSchema,
    }, (_input, context) => pause(context, false)),
    define<{ agent?: string; placeType?: DelegationPlaceType; placeId?: string; delegation?: string; task?: string; before?: string; limit?: number }>({
      ...base, id: "identity.activity.list", kind: "query", effect: "none", idempotent: true, channels: everywhere, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: ACTIVITY_RESOURCE }],
      description: "Lists what the caller's agents did for them in the active organization, or what an agent appointed to a meeting or Chat space did when `placeType`/`placeId` or `delegation` is given (for its appointer, a host or space manager, or an administrator), by task, the latest first: who started it, which agent did it, the place and appointment when delegated, for a person or for the organization, and from where; and each step: the capability called, the acts it was, on which resource, under which grant or appointment id, whether it is done, failed, refused or waits, with the code, the way out and the rule, the request it waits for, the queued task it ran in, how many times the same operation was recorded, and whether it can be undone by the undo its capability declares. The task, operation and grant ids are the ones the organization's audit shows. A resource is named only where the caller may see it now. An app calling for its person is shown its own tasks only.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          agent: { ...id, description: "One agent or app, by the id identity.agent.list gives." },
          placeType: { enum: [...delegationPlaces], description: "Filter to an appointed meeting (`rtc.call`) or Chat space (`chat.conversation`); pair with `placeId`." },
          placeId: { ...id, description: "The call or conversation id whose appointed agent's activity to read." },
          delegation: { ...id, description: "One appointment (delegation) id whose activity to read." },
          ...page,
        },
      },
      output: tasksOutput,
    }, (input, context) => {
      if (input.placeType || input.placeId || input.delegation) {
        if ((input.placeType && !input.placeId) || (!input.placeType && input.placeId)) {
          throw new WorkspaceError("invalid_input", "Provide both `placeType` and `placeId`, or provide `delegation`.");
        }
        return placeActivity(context, input);
      }
      return activity(context, ownScope(context, input.agent), input);
    }),
    define<{ operation: string }>({
      ...base, id: UNDO, kind: "command", effect: "destructive", idempotent: false, channels: ["http", "mcp", "cli"], leftOut: { automation: personsOwn }, requires: { scopes: ["write"] },
      acts: [{ act: "undo", resource: ACTIVITY_RESOURCE }],
      description: "Undoes one act of an agent of the caller's, named by its operation from identity.activity.list, by the undo its capability declares: something it made goes to the trash or is deleted, something it put in the trash is restored. The undoing is the caller's own act, run with their access as it is now. An act whose capability declares no undo is refused as unsupported, and stands as the activity says. Answers with the step, marked undone.",
      input: { type: "object", additionalProperties: false, required: ["operation"], properties: { operation: { ...id, description: "The step's operation." } } },
      output: activityStepSchema,
    }, (input, context) => undo(context, input.operation)),
    ...options.checkSharedActivity ? [define<{ account: string; task?: string; before?: string; limit?: number }>({
      ...base, id: "identity.sharedagent.activity.list", kind: "query", effect: "none", idempotent: true,
      channels: ["http", "mcp", "cli"], leftOut: { automation: personsOwn },
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "identity.sharedagent", target: "account" }],
      description: "Shows the current maintainers the service's audit activity, without personal work notes or the right to undo an operation.",
      input: { type: "object", additionalProperties: false, required: ["account"], properties: { account: id, ...page } },
      output: tasksOutput,
    }, async (input, context) => {
      await options.checkSharedActivity!(context, input.account);
      return activity(context, { actor: input.account, agent: true, notes: false }, input);
    })] : [],
    define<{ account: string; task?: string; before?: string; limit?: number }>({
      ...base, id: "identity.serviceaccount.activity.list", kind: "query", effect: "none", idempotent: true, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: ACTIVITY_RESOURCE }],
      description: "Lists what one of the organization's service accounts did, by task, for the administrators who manage it: the same tasks, steps and ids as identity.activity.list gives a person, with the service account's own grants. A resource is named only where the administrator may see it now.",
      input: { type: "object", additionalProperties: false, required: ["account"], properties: { account: { ...id, description: "The service account's id." }, ...page } },
      output: tasksOutput,
    }, async (input, context) => {
      const account = await serviceAccounts.of(input.account);
      if (!account || account.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such service account in this organization.");
      return activity(context, { actor: account.id, agent: true, notes: false }, input);
    }, (context) => {
      if (context.delegation || (!administers(context.role) && !context.scopes.includes("admin"))) throw new WorkspaceError("forbidden", "Only the organization's administrators see what its service accounts did.", { detail: { resolution: "ask_admin" } });
    }),
  ];
  return { capabilities, list, activity, undo };
}
