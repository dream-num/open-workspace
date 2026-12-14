import type { Bus } from "@open-workspace/server-core/bus";
import { forwardRuleDeliveries } from "./forward-rule-deliveries.ts";
import { chatForwardRules } from "./forward-rules.ts";
import { chatForwarding } from "./forward.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { FileCapabilities } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { GrantDuration } from "@open-workspace/core/grant";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { ChatTargets } from "@open-workspace/server-core/chat-targets";
import type { NotificationRequest } from "@open-workspace/core/notification";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModelService } from "@open-workspace/server-core/models";
import type { ChatCalls } from "./calls.ts";
import { chatAvailability, chatCapabilities } from "./capabilities.ts";
import { catchUp } from "./catch-up.ts";
import { createTimeService } from "@open-workspace/intl/time";
import { DIGEST_TASK, spaceSummaries, type DigestTask, type QuietTask } from "./summaries.ts";
import { DECISION_TASK, decisionLog, type DecisionTask } from "./decision-log.ts";
import { WELCOME_TASK, spaceManagement, type WelcomeTask } from "./management.ts";
import { createRequests } from "@open-workspace/server-core/requests";
import { memoryRequests } from "@open-workspace/server-core/requests/memory";
import { requestCapabilities } from "@open-workspace/server-core/requests/capabilities";
import type { DocumentReview } from "@open-workspace/server-core/document-review";
import { startConsumer } from "./consumer.ts";
import { insideTransaction, memoryChat } from "./memory.ts";
import type { ChatProvider } from "./provider.ts";
import { matrixProvider } from "./providers/matrix.ts";
import { chatRecipients } from "./recipients.ts";
import { chatSearch } from "./search.ts";
import { createChat } from "./service.ts";
import { chatSettingsOf } from "./settings.ts";
import { spaceAgents } from "./space-agent.ts";
import { spaceAnswers } from "./answers.ts";
import { managedWake, type ManagedTask } from "./managed.ts";
import type { SharedFileAnswers } from "@open-workspace/server-core/knowledge";
import type { Audiences } from "@open-workspace/server-core/audiences";
import { AUDIENCE_DEFAULTS, type AudienceVerdict } from "@open-workspace/core/audience";
import { MESSAGE, type BridgeRecallWarning, type ChatApprovalCard } from "@open-workspace/chat-contracts";
import { callerOf } from "@open-workspace/server-core/documents";
import { chatAudience } from "./audience.ts";
import { carryAppointment } from "@open-workspace/server-core/agent-delegations";
import { standInAccounts, standInDelegations, standInRuns } from "./space-agent.testing.ts";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { peopleCapabilities } from "@open-workspace/core/people";

/*
 * What the module's own tests share: the Matrix stand-in of tests/support started as a program of its own, and Chat put
 * together around it with the memory store and stand-ins for the organization, Drive and the events, behind the
 * capability pipeline with every output checked against its schema.
 */

export const KEY = "chat-unit-test-key";

/** What another module's store does when asked inside one of Chat's transactions: it refuses, as the databases' do. */
const outsideOnly = <T extends (...input: never[]) => Promise<unknown>>(work: T): T => ((...input: Parameters<T>) => insideTransaction()
  ? Promise.reject(new Error("Inside `atomically`, use the repository it hands over.")) : work(...input)) as T;

/** Starts the stand-in homeserver on a free port; `data` keeps its state across a restart. */
export async function startHomeserver(data?: string): Promise<{ url: string; stop(): Promise<void> }> {
  const script = fileURLToPath(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url));
  const child: ChildProcess = spawn(process.execPath, [script], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test", ...(data ? { MATRIX_DATA: data } : {}) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", (code) => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
  return { url, stop: () => new Promise((resolve) => { child.once("exit", () => resolve()); child.kill(); }) };
}

export interface Person { id: string; name: string; email: string; role: WorkspaceRole }
export const people: Person[] = [
  { id: "ada", name: "Ada Lovelace", email: "ada@example.com", role: "owner" },
  { id: "grace", name: "Grace Hopper", email: "grace@example.com", role: "member" },
  { id: "bob", name: "Bob Kahn", email: "bob@example.com", role: "member" },
  { id: "mei", name: "Mei Lin", email: "mei@example.com", role: "member" },
  { id: "lee", name: "Lee Chen", email: "lee@example.com", role: "member" },
  { id: "hedy", name: "Hedy Guest", email: "hedy@partner.test", role: "guest" },
];

export const as = (id: string, workspace = "acme"): ExecutionContext => {
  const person = people.find((entry) => entry.id === id)!;
  return { workspace, role: person?.role ?? "member", actor: { id, name: person?.name ?? id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r-${id}` };
};

/** A small Drive: files each with an owner and who else may read them. */
export function fakeDrive() {
  const files = new Map<string, WorkspaceFile & { owner: string; readers: Set<string>; trashed?: boolean }>();
  const conversationGrants = new Map<string, Set<string>>();
  const uploadFolders = new Map<string, string>();
  const sent: { file: string; app: string; place: string; resource: string; name?: string; by: string }[] = [];
  let membersOf: (conversation: string) => Promise<string[]> = async () => [];
  const reads = async (user: string, id: string) => {
    const file = files.get(id);
    if (!file) return false;
    if (file.owner === user || file.readers.has(user)) return true;
    for (const conversation of conversationGrants.get(id) ?? []) if ((await membersOf(conversation)).includes(user)) return true;
    return false;
  };
  const capabilities = (owner: boolean): FileCapabilities => ({
    canRead: true, canComment: true, canEdit: owner, canCreateChild: owner, canMove: owner, canTrash: owner, canDelete: owner, canSeeAccess: true, canShare: owner,
    canManageAccess: owner, canCopy: true, canDuplicate: true, canPrint: true, canDownload: true, canExport: true, canReadHistory: owner,
  });
  const documents: Documents = {
    find: outsideOnly(async (caller, id) => { const file = files.get(id); return file && !file.trashed && await reads(caller.user, id) ? file : undefined; }),
    async read() { return { snapshot: undefined, revision: 0 }; },
    async create(caller, file, _content, initialize) {
      const made = { ...file, createdAt: 1, modifiedAt: 1, owner: caller.user, readers: new Set<string>() } as WorkspaceFile & { owner: string; readers: Set<string> };
      await initialize?.(made);
      files.set(file.id, made);
      return made;
    },
    async upload() { throw new Error("Chat uploads through the Drive HTTP endpoint."); },
    async save() { throw new Error("not here"); },
    allowed: outsideOnly(async (caller, id) => reads(caller.user, id)),
    async capabilities(caller, id) { return await reads(caller.user, id) ? capabilities(files.get(id)!.owner === caller.user) : undefined; },
    async entry(_workspace, id) { return files.get(id); },
    async mirror() {},
    // Drive's App/Place folders (OD3), made at once and so never twice for one place.
    async uploadFolder(caller, place) {
      const ensure = (key: string, name: string, parentId: string | null) => {
        const kept = uploadFolders.get(key);
        if (kept && files.get(kept) && !files.get(kept)!.trashed) return kept;
        const id = `folder-${uploadFolders.size + files.size + 1}`;
        uploadFolders.set(key, id);
        files.set(id, { id, name, kind: "folder", parentId, createdAt: 1, modifiedAt: 1, owner: caller.user, readers: new Set<string>() } as never);
        return id;
      };
      const appFolder = ensure([caller.workspace, caller.user, place.app, ""].join("\u0000"), place.appName, null);
      const folder = ensure([caller.workspace, caller.user, place.app, place.place].join("\u0000"), place.placeName, appFolder);
      return { app: place.app, place: place.place, folder };
    },
    async sent(caller, ids, place) {
      for (const file of ids) if (await reads(caller.user, file)) sent.push({ file, ...place, by: caller.user });
    },
  };
  const authorization = {
    async grant(_context: ExecutionContext, resource: { id: string }, subject: { kind: string; id?: string }) {
      if (subject.kind === "chat.conversation") conversationGrants.set(resource.id, new Set([...conversationGrants.get(resource.id) ?? [], subject.id!]));
      else files.get(resource.id)?.readers.add(subject.id!);
      return { owner: "", grants: [], settings: [] };
    },
    async revoke(_context: ExecutionContext, resource: { id: string }, subject: { kind: string; id?: string }) {
      if (subject.kind === "chat.conversation") conversationGrants.get(resource.id)?.delete(subject.id!);
      else files.get(resource.id)?.readers.delete(subject.id!);
      return { owner: "", grants: [], settings: [] };
    },
    register() {},
    registerSubjects() {},
  } as unknown as Authorization;
  return {
    files, documents, authorization, sent,
    add(id: string, owner: string, name: string, readers: string[] = []) {
      files.set(id, { id, name, kind: "sheet", parentId: null, createdAt: 1, modifiedAt: 1, owner, readers: new Set(readers) } as never);
    },
    follow(members: (conversation: string) => Promise<string[]>) { membersOf = members; },
  };
}

export function fakeEvents() {
  const published: EventEnvelope[] = [];
  const candidates = new Map<string, readonly string[] | undefined>();
  const events = {
    async publish(context: ExecutionContext, type: string, data: unknown, options?: { subject?: string; liveCandidates?: readonly string[] }) {
      const event = { id: `e${published.length + 1}`, type, data, subject: options?.subject, workspace: context.workspace, actorid: context.actor.id } as unknown as EventEnvelope;
      published.push(event);
      candidates.set(event.id, options?.liveCandidates);
      return event;
    },
    declare() {}, definitions: () => [], subscribe() {}, listen: () => () => {}, dispatch: async () => 0, get: async () => undefined, list: async () => [],
  } as unknown as Events;
  return { events, published, candidates, of: (type: string) => published.filter((event) => event.type === type) };
}

/** Chat put together around a homeserver at `url`. `values` are the organization's settings. */
export function chatFor(url: string, values: Record<string, unknown> = {}, options: {
  provider?(repository: ReturnType<typeof memoryChat>): ChatProvider;
  bus?: Bus;
  now?: () => number; roles?: Map<string, WorkspaceRole>; models?: ModelService; calls?: ChatCalls; targets?: ChatTargets;
  /** People's Workspace Agents, by person (CA1): with them a space can be given an agent, against stand-ins of the keeper and the runner. */
  agents?: Record<string, { id: string; name: string; paused?: boolean }>;
  /** The organization's service accounts, and the spaces its administrators gave each. */
  serviceAccounts?: ServiceAccounts; given?(workspace: string, conversation: string, account: string): Promise<boolean>;
  /** Knowledge's answers, and the audience service, where a test gives them (CA2). */
  answers?: SharedFileAnswers; audiences?: Audiences;
  /** The organization's language and time zone, for the digest's time and words (CA5). */
  localization?: { uiLocale: string; timeZone: string };
  /** Whether a document's agent changes are held for review, for the decision log (CA5). */
  review?: DocumentReview;
  /** The keeper tells of an end only after the call that made it answered, as another machine hears of it. */
  endsLater?: boolean;
  /** How long the organization holds a mention before its person is told, as the notifications module answers it (MN1). */
  mentionDelaySeconds?: number;
  /** Group memberships by user id, and group display names by group id (CA3). */
  groups?: Record<string, string[]>;
  groupNames?: Record<string, string>;
  /** Optional interactive approval card lookup for tests. */
  approvalCards?: (context: ExecutionContext, conversationId: string, messages: readonly string[]) => Promise<Map<string, ChatApprovalCard>>;
  /** Optional configuration service for testing chat.policy.update. */
  configuration?: import("@open-workspace/server-core/config/service").ConfigurationService;
  /** Optional custom cover avatar store for tests. */
  avatars?: () => import("./avatar.ts").ConversationAvatarStore;
} = {}) {
  const repository = memoryChat();
  const settingsValues: Record<string, unknown> = { "chat.matrix.url": url, ...values };
  const settings = chatSettingsOf({
    value: async (key) => settingsValues[key] as never,
    secret: async (key) => key === "chat.matrix.jwtKey" ? KEY : undefined,
  });
  const roles = options.roles ?? new Map(people.map((person) => [person.id, person.role]));
  const memberships = {
    of: async () => [], admit: async () => {}, invitations: async () => [], answer: async () => undefined, local: async () => ({ id: "acme", name: "Acme", role: "owner" }),
    groupsOf: async (_workspace: string, userId: string) => options.groups?.[userId] ?? [],
    groupNames: async (_workspace: string, groupIds: string[]) => new Map(groupIds.flatMap((id) => options.groupNames?.[id] ? [[id, options.groupNames[id]] as const] : [])),
    roles: outsideOnly(async (_workspace: string, ids: string[]) => new Map(ids.filter((id) => roles.has(id)).map((id) => [id, roles.get(id)!]))),
    people: outsideOnly(async (_workspace: string, ids: string[]) => people.filter((person) => ids.includes(person.id) && roles.has(person.id)).map(({ id, name, email }) => ({ id, name, email }))),
  } as unknown as Memberships;
  const drive = fakeDrive();
  const { events, published, of, candidates } = fakeEvents();
  const provider = options.provider?.(repository) ?? matrixProvider((workspace) => settings.matrix(workspace));
  const requests = createRequests({
    repository: memoryRequests(), events,
    administrators: async () => [...roles.entries()].filter(([, role]) => role === "owner" || role === "admin").map(([id]) => id),
    ...(options.now ? { now: options.now } : {}),
  });
  const registry = createRegistry({ checkOutputs: true, requests });
  registry.register(requestCapabilities(requests));
  // The keeper reads the organization's rule for grants, as Identity's does, from the same settings.
  const delegations = standInDelegations({ ...(options.now ? { now: options.now } : {}), later: options.endsLater === true,
    grants: async () => ({ maximum: settingsValues["identity.grantMaximum"] as GrantDuration | undefined, untilRevoked: settingsValues["identity.grantUntilRevoked"] === true }) });
  const runs = standInRuns();
  const agentNotices: NotificationRequest[] = [];
  // The agents of spaces are built on the service that shows them, as in the module's own start.
  let agents: ReturnType<typeof spaceAgents> | undefined;
  let onRecallBridged: ((workspace: string, conversation: string, message: string) => Promise<BridgeRecallWarning[]>) | undefined;
  const chat = createChat({
    configuration: options.configuration,
    registry, repository, provider, settings, memberships, bus: options.bus, documents: drive.documents, authorization: drive.authorization, events,
    ...(options.mentionDelaySeconds ? { mentionDelay: async () => options.mentionDelaySeconds! } : {}),
    ...(options.approvalCards ? { approvalCards: options.approvalCards } : {}),
    ...(options.avatars ? { avatars: options.avatars } : {}),
    onRecallBridged: async (workspace, conversation, message) => await onRecallBridged?.(workspace, conversation, message) ?? [],
    ...(options.models ? { models: options.models } : {}), ...(options.now ? { now: options.now } : {}),
    ...(options.agents ? { spaceAgents: {
      shown: async (context, conversations) => agents!.shown(context, conversations), availability: async (context) => agents!.availability(context),
      named: async (workspace, conversation) => agents!.named(workspace, conversation),
      currentReader: async (workspace, conversation, delegation) => await agents?.currentReader(workspace, conversation, delegation) ?? false,
      mentionNames: async (workspace, conversation, ids) => agents!.mentionNames(workspace, conversation, ids),
    } } : {}),
  });
  if (options.agents) {
    registry.registerAgentDelegations({
      offers: (capability) => delegations.hostActs.act(capability).length > 0,
      rule: (context, definition, input, resumes) => delegations.port.rule(context, definition, input, resumes),
      bind: (delegation, binding) => delegations.port.bind(delegation, binding),
    });
    const named = Object.fromEntries(Object.entries(options.agents).map(([person, agent]) => [person, { ...agent, of: people.find((entry) => entry.id === person)?.name ?? person }]));
    agents = spaceAgents({
      chat, repository, settings, events, documents: drive.documents, memberships, delegations: () => delegations.port, hostActs: () => delegations.hostActs,
      accounts: () => standInAccounts(named), runs: () => runs.port, ...(options.serviceAccounts ? { serviceAccounts: options.serviceAccounts } : {}),
      ...(options.given ? { given: options.given } : {}),
      notifications: { async notify(_context, request) { agentNotices.push(request); return { told: request.recipients }; } },
      ...(options.now ? { now: options.now } : {}), retryDelays: [10, 10],
    });
    agents.link();
    // The directory's cards, as the organization module answers them: members' agents by id, for a mention of one that is no longer a space's.
    registry.register([{
      definition: peopleCapabilities.get,
      async run(input) {
        const ids = (input as { ids: string[] }).ids;
        return { people: Object.entries(named).filter(([, agent]) => ids.includes(agent.id)).map(([person, agent]) => ({ kind: "agent", id: agent.id, name: agent.name, of: person, ofName: agent.of })) };
      },
    }]);
  }
  drive.follow(async (conversation) => (await repository.members("acme", conversation)).filter((member) => member.state === "active").map((member) => member.user));
  const search = chatSearch(chat, repository, provider);
  const recipients = chatRecipients({ chat, settings, registry, targets: () => options.targets });
  const forward = chatForwarding({ chat, settings, registry, documents: drive.documents, targets: () => options.targets, origin: "https://workspace.example.test" });
  const ruleNotices: NotificationRequest[] = [];
  const deliveries = forwardRuleDeliveries(chat, forward, provider, () => options.targets, events, options.now, {
    async notify(_context, request) { ruleNotices.push(request); return { told: request.recipients }; },
    async roles(_workspace, users) {
      if (!insideTransaction()) throw new Error("A manager is checked inside the transaction that stops the rule.");
      return new Map(users.flatMap(user => roles.has(user) ? [[user, roles.get(user)!] as const] : []));
    },
  });
  onRecallBridged = deliveries.revisedNow;
  const rules = chatForwardRules(chat, forward, events, options.now);
  registry.register(chatCapabilities(chat, { search, recipients, forward, rules, settings, provider, repository, calls: options.calls, ...(agents ? { agents } : {}), ...(options.configuration ? { configuration: options.configuration, events, memberships } : {}) }));
  if (agents) registry.register(agents.capabilities);
  const answerNotices: NotificationRequest[] = [];
  // As the notifications port: each key tells its recipients once.
  const tell = async (request: NotificationRequest) => {
    if (answerNotices.some((entry) => entry.key === request.key)) return { told: [] };
    answerNotices.push(request);
    return { told: request.recipients };
  };
  // The audience service as the authorization module provides it (AX2), over Chat's own source and reader: Drive
  // files read through the fake Drive, one principal at a time. `audienceReads` counts how often an audience is read.
  const audienceReads = { of: 0 };
  const audiences: Audiences = options.audiences ?? (() => {
    const mine = chatAudience(chat, repository, memberships);
    const contextOf = (workspace: string, principal: { id: string; role: WorkspaceRole }): ExecutionContext =>
      ({ workspace, role: principal.role, actor: { id: principal.id, name: principal.id, kind: "person" }, scopes: ["read"], channel: "automation", requestId: `audience-${principal.id}` });
    return {
      register() {}, registerReader() {},
      async of(place) { audienceReads.of++; return mine.source.present(place.workspace, place.id); },
      async readable(audience, resources) {
        const now = await mine.source.present(audience.workspace, audience.place.id);
        const same = now?.revision === audience.revision && now.principals.length <= AUDIENCE_DEFAULTS.principals;
        const verdicts: AudienceVerdict[] = [];
        for (const [index, resource] of resources.entries()) {
          let readable = same && audience.principals.length > 0 && index < AUDIENCE_DEFAULTS.candidates;
          for (const principal of readable ? audience.principals : []) {
            if (!readable) break;
            const context = contextOf(audience.workspace, principal);
            readable = resource.type === "drive.file" ? await drive.documents.allowed(callerOf(context), resource.id, "read")
              : resource.type === MESSAGE ? (await mine.reader.reads(context, [resource]))[0] === true : false;
          }
          verdicts.push({ resource, readable, ...(readable ? {} : { reason: "unreadable" as const }) });
        }
        return verdicts;
      },
    };
  })();
  /** The digests and quiet threads queued, as the task queue would keep them; a test runs them when it says they are due (CA5). */
  const queued: { kind: string; task: object; runAfter: number; key: string }[] = [];
  const decisions = agents && decisionLog({
    chat, repository, agents, registry: () => registry, documents: drive.documents, review: () => options.review, time: createTimeService(), events,
    localization: async () => options.localization ?? { uiLocale: "en-US", timeZone: "UTC" }, ...(options.now ? { now: options.now } : {}),
    async schedule(kind, task, runAfter, key) { if (!queued.some((entry) => entry.key === key)) queued.push({ kind, task, runAfter, key }); },
  });
  if (decisions) registry.register([decisions.capability(chatAvailability(settings))]);
  const summaries = agents && spaceSummaries({
    chat, repository, settings, agents, models: () => options.models, audiences: () => audiences, registry: () => registry, time: createTimeService(), events,
    notifications: { notify: (_context, request) => tell(request) }, ...(options.now ? { now: options.now } : {}),
    localization: async () => options.localization ?? { uiLocale: "en-US", timeZone: "UTC" },
    async schedule(kind, task, runAfter, key) { if (!queued.some((entry) => entry.key === key)) queued.push({ kind, task, runAfter, key }); },
    ...(decisions ? { decided: decisions.decided } : {}),
  });
  if (summaries) registry.register(summaries.capabilities(chatAvailability(settings)));
  const answers = agents && spaceAnswers({
    chat, repository, agents, answers: () => options.answers, audiences: () => audiences, documents: drive.documents, events,
    notifications: { notify: (_context, request) => tell(request) }, ...(options.now ? { now: options.now } : {}),
    ...(summaries ? { conclusion: summaries.conclusionOf } : {}),
  });
  if (answers) registry.register(answers.capabilities);
  const management = agents && spaceManagement({
    chat, repository, settings, memberships, events, registry: () => registry, requests: () => requests,
    agents, ...(options.models ? { models: () => options.models } : {}),
    notifications: { notify: (_context, request) => tell(request) }, ...(options.now ? { now: options.now } : {}),
    async schedule(kind, task, runAfter, key) { if (!queued.some((entry) => entry.key === key)) queued.push({ kind, task, runAfter, key }); },
  });
  if (management) {
    management.link();
    registry.register(management.capabilities(chatAvailability(settings)));
  }
  // A reader's catch-up (CA5), against the models a test gives.
  if (agents) registry.register([catchUp({ chat, repository, agents, models: () => options.models, documents: drive.documents, served: chatAvailability(settings) }).capability]);
  /** Managed mode's waits, as the task queue would keep them; a test runs them when it says they are due. */
  const waiting: { task: ManagedTask; runAfter: number; key: string }[] = [];
  const managed = agents && managedWake({
    chat, repository, settings, agents, notifications: { notify: (_context, request) => tell(request) },
    async schedule(task, runAfter, key) { if (!waiting.some((entry) => entry.key === key)) waiting.push({ task, runAfter, key }); }, ...(options.now ? { now: options.now } : {}),
  });
  if (agents) {
    // The stand-in run answers as Copilot's does: one call, under the appointment, in the run's own chain.
    runs.state.act = async (context, wake) => {
      const run = runs.wakes.at(-1)!.run;
      const call: ExecutionContext = { workspace: context.workspace, ...(context.role ? { role: context.role } : {}), actor: context.actor, scopes: context.scopes, channel: "automation", requestId: `call-${run}`, correlationId: run };
      await registry.execute("chat.agent.answer", { conversation: wake.space.conversation, message: wake.message }, carryAppointment(context, call));
    };
  }
  /** Hands the events published since the last call to the agents' subscribers, as the bus does. */
  let handed = 0;
  async function deliver() {
    while (handed < published.length) {
      const event = published[handed++]!;
      if (event.type === "chat.mention.created") await agents?.mentioned(event);
      if (["chat.member.removed", "chat.member.changed", "chat.conversation.deleted"].includes(event.type)) await agents?.placeChanged(event);
      if (event.type === "chat.member.added") await management?.onMemberAdded(event);
      if (event.type === "chat.message.created") { await managed?.created(event); await summaries?.replied(event); await management?.onMessageCreated(event); }
      if (event.type === "chat.thread.resolved") {
        const data = event.data as { conversation: string; thread: string };
        await summaries?.closed(event.workspace, data.conversation, data.thread, { id: event.id, correlationid: event.id });
        await management?.onThreadResolved(event);
      }
      if (event.type === "chat.message.removed" || event.type === "chat.conversation.deleted") {
        const data = event.data as { conversation: string; message?: string };
        await answers?.gone(event.workspace, data.conversation, event.type === "chat.message.removed" ? data.message : undefined);
        await management?.gone(event.workspace, data.conversation, event.type === "chat.message.removed" ? data.message : undefined);
      }
      if (event.type === "workspace.request.approved") await management?.onRequestApproved(event);
    }
  }
  const consumer = startConsumer({ repository, provider, events, roles: chat.rolesOf, run: false, log: () => {}, ...(options.now ? { now: options.now } : {}) });
  const call = <T = unknown>(id: string, input: object, context: ExecutionContext) => registry.execute(id, input, context) as Promise<T>;
  return { chat, call, rules, ruleNotices, deliveries, repository, provider, published, of, candidates, events, drive, settings, settingsValues, roles, memberships, consumer, registry, requests,
    agents, delegations, runs, agentNotices, deliver, answerNotices, waiting, managed, management, audienceReads, queued, summaries,
    /** Runs the batched welcome tasks due by a time (CA3). */
    async welcomesDue(at: number) {
      const ready = queued.filter((entry) => entry.kind === WELCOME_TASK && entry.runAfter <= at);
      for (const entry of ready) queued.splice(queued.indexOf(entry), 1);
      const results = [];
      for (const entry of ready) results.push(await management!.welcomeDue("acme", entry.task as WelcomeTask, { id: entry.key, correlationid: entry.key }));
      await deliver();
      return results;
    },
    /** Runs the digests and quiet threads due by a time, in the order they were queued, as the task queue would (CA5). */
    async summariesDue(at: number) {
      const ready = queued.filter((entry) => entry.kind !== WELCOME_TASK && entry.runAfter <= at);
      for (const entry of ready) queued.splice(queued.indexOf(entry), 1);
      const results = [];
      for (const entry of ready) {
        const cause = { id: entry.key, correlationid: entry.key };
        results.push(entry.kind === DIGEST_TASK ? await summaries!.due("acme", entry.task as DigestTask, cause)
          : entry.kind === DECISION_TASK ? await decisions!.due("acme", entry.task as DecisionTask, cause).catch((error: unknown) => ({ added: false, error }))
          : await summaries!.quiet("acme", entry.task as QuietTask, cause));
      }
      await deliver();
      return results;
    },
    /** Runs the managed waits that are due now, in the order they were queued, as the task queue would. */
    async due(at = Infinity, together = false) {
      const ready = waiting.filter((entry) => entry.runAfter <= at);
      for (const entry of ready) waiting.splice(waiting.indexOf(entry), 1);
      const run = (entry: (typeof ready)[number]) => managed!.due("acme", entry.task, { id: entry.key, correlationid: entry.key });
      // `together` runs them at once, as a queue with several workers does.
      const results = together ? await Promise.all(ready.map(run)) : [];
      if (!together) for (const entry of ready) results.push(await run(entry));
      await deliver();
      return results;
    } };
}
