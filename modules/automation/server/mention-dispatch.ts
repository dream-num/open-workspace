import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { A2A_VERSION, agentStates, type AgentState } from "@open-workspace/automation-contracts/agents";
import { routes } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { GrantItem } from "@open-workspace/core/grant";
import type { MentionTask } from "@open-workspace/core/mention-task";
import type { TaskReach } from "@open-workspace/core/task";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { itemCovers, type Capability, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Identity } from "@open-workspace/server-core/identity";
import type { Mentionable } from "@open-workspace/server-core/mentionable";
import { mentionGrantDetails, type TaskBinding, type TaskCredentials } from "@open-workspace/server-core/task-credentials";
import { A2A_HEADER, cancelTask, errorOf, getTask, listContextTasks, NotA2a, readAnswer, readContextTask, sendMessage } from "./a2a.ts";
import { recordCrossSystemSpan, resolveOutboundTrace, type CrossSystemTracesRepository } from "@open-workspace/server-core/trace-propagation";
import { agentCardRules } from "./agent-card.ts";
import type { Connectors } from "./connectors.ts";
import { answerBody, send, type OutsideTransport } from "./outside.ts";
import type { AutomationRepository, Connector, StoredMentionTask } from "./repository.ts";

const dispatchId = "automation.mentiontask.dispatch";
// Sending reads the thread and the files named. The answer is posted by Chat as the app (CHAT_POSTS), not by the
// agent's credential: the reply item the author granted is required before each step, but is no act of the send.
const dispatchActs = [
  { act: "read", resource: "chat.thread" },
  { act: "read", resource: "drive.file", when: "files" },
];
export function mentionReach(workspace: string, thread: string, files: string[], items: readonly string[] = []): TaskReach {
  const root = { workspace, type: "chat.thread", id: thread };
  const documents = files.map(id => ({ workspace, type: "drive.file", id }));
  return { capability: dispatchId, channel: "automation", items, targets: [root, ...documents], conditions: { files: files.length > 0 },
    acts: dispatchActs.filter(entry => !entry.when || files.length > 0).map(({ act, resource }) => ({ act, resource })),
    uses: [{ resource: root, action: "read" }, ...documents.map(resource => ({ resource, action: "read" }))] };
}

export type MentionRpc = (
  | { method: "send"; text: string; messageId: string; remote?: string; contextId?: string }
  | { method: "get" | "cancel"; remote: string }
  | { method: "find"; contextId: string }
) & { timeoutMs?: number };
type Result = { state: AgentState; text: string; task?: string; contextId?: string };

const bindingOf = (task: MentionTask): TaskBinding => ({ person: task.author, client: task.connector, workspace: task.workspace, task: task.id });

interface Options {
  repository: AutomationRepository;
  registry: CapabilityRegistry;
  authorization?: Authorization;
  identity?: Identity;
  mentionable: Mentionable;
  credentials(): TaskCredentials | undefined;
  checkSending?: Connectors["checkSending"];
  origin(): string;
  now(): number;
  timeoutMs(workspace: string): Promise<number>;
  transport?: OutsideTransport;
  traces?: CrossSystemTracesRepository;
}

// Only the worker supplies the bound task and the pending A2A operation. Neither is accepted as wire input.
const dispatch = Symbol("mention task dispatch");
type DispatchContext = ExecutionContext & { [dispatch]?: { task: StoredMentionTask; request?: MentionRpc;
  bounded?(context: DispatchContext): void; checked?(context: ExecutionContext): void } };
const noGrant = () => new WorkspaceError("forbidden", "The author's grant no longer covers this thread and its named files.");
const workerOnly = "Only the worker for a person's admitted mention can dispatch this task.";

export function startMentionDispatch(options: Options) {
  const { registry, repository } = options;
  async function timeoutMs(connector: Connector) {
    return Math.min(connector.timeoutMs ?? Infinity, await options.timeoutMs(connector.workspace));
  }
  async function grant(task: MentionTask, author: ExecutionContext, expectedGrant?: string) {
    if (author.actor.kind !== "person" || author.actor.agent || author.workspace !== task.workspace || author.actor.id !== task.author
      || (author.delegation && (author.delegation.grant !== expectedGrant || author.delegation.client !== task.connector))) throw noGrant();
    const credentials = options.credentials();
    if (!credentials) throw new WorkspaceError("not_configured", "Identity cannot check the author's grants for this mention task.");
    const found = await credentials.grantItems(bindingOf(task));
    const active = found.filter(item => !item.confirm && item.revokedAt === undefined
      && (item.expiresAt === undefined || item.expiresAt > options.now()) && (!expectedGrant || expectedGrant === item.grant)
      && (!task.reach.items.length || task.reach.items.includes(item.id)));
    // Identity keeps one parent grant per organization, person and client.
    const id = active[0]?.grant;
    if (!id || active.some(item => item.grant !== id)) return;
    const items = new Set<string>();
    // Whom the app may reply to, as the item that covers the reply says: absent, the item names no audience.
    let replyAudience: GrantItem["audience"];
    for (const detail of mentionGrantDetails(task)) {
      const resource = { workspace: task.workspace, type: detail.resource.kind, id: detail.resource.id! };
      for (const act of detail.actions) {
        let covering: GrantItem | undefined;
        for (const item of active) {
          // The pipeline's own test of an item; one limited to an audience covers an ask for the same audience.
          const grantCovers = options.authorization?.grantCovers;
          if (await itemCovers(item, act, resource.type, resource, { now: options.now(), workspace: task.workspace,
            audience: limit => isDeepStrictEqual(limit, detail.audience),
            covers: grantCovers && ((each, act, target) => grantCovers(author, each, task.workspace, act, target)) })) { covering = item; break; }
        }
        if (!covering) return;
        items.add(covering.id);
        if (act === "reply") replyAudience = covering.audience;
      }
    }
    return { id, items: [...items], ...(replyAudience !== undefined && { replyAudience }) };
  }

  // An entry of `acts` with `when` applies whenever its property is given, an empty list included: no files, no property.
  const inputOf = (task: StoredMentionTask) => ({ task: task.id, ...(task.files.length > 0 && { files: task.files }) });
  async function callerFor(task: StoredMentionTask, author: ExecutionContext, grantId: string): Promise<DispatchContext> {
    // A task mentioned before its author was signed out of the organization stays ended once they sign in again (ADP-003).
    const principal = await options.identity?.delegation?.(grantId, author.actor, undefined, task.createdAt);
    if (principal?.kind !== "person" || principal.user.id !== task.author || principal.workspace?.id !== task.workspace
      || principal.workspace.role === "guest" || principal.via?.client !== task.connector || principal.via.grant !== grantId) throw noGrant();
    // A person waiting for first consent has an empty queue ceiling. Their newly admitted delegation starts here.
    // A worker already queued under this grant carries its original ceiling into every subsequent check.
    const caller = author.delegation ? author : { workspace: author.workspace, actor: author.actor, requestId: author.requestId, correlationId: task.id };
    return { ...caller, role: principal.workspace.role, channel: "automation", correlationId: task.id,
      scopes: principal.scopes.filter(scope => scope !== "admin" && author.scopes.includes(scope)), taskId: task.id, delegation: principal.via };
  }

  async function withinReach(task: StoredMentionTask, author: ExecutionContext, grantId: string) {
    const caller = await callerFor(task, author, grantId);
    let bounded: DispatchContext | undefined;
    // recheckTask supplies its ceiling-limited caller to availability. Use it only after *all* checks succeed.
    caller[dispatch] = { task, bounded(context) { bounded = context; } };
    await registry.recheckTask(caller, task.reach);
    if (!bounded) throw noGrant();
    return bounded;
  }

  async function admittedContext(task: StoredMentionTask, author: ExecutionContext, grantId: string) {
    const caller = await withinReach(task, author, grantId);
    let admitted: ExecutionContext | undefined;
    caller[dispatch] = { task, checked(context) { admitted = context; } };
    const { refusal } = await registry.check(dispatchId, inputOf(task), caller);
    if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
    if (!admitted) throw noGrant();
    return admitted;
  }

  async function exchange(task: StoredMentionTask, request: MentionRpc, context: ExecutionContext, signal?: AbortSignal): Promise<Result> {
    const connector = await repository.connector(task.workspace, task.connector);
    if (connector?.kind !== "agent" || !await options.mentionable.get(task.workspace, task.author, "chat", connector.id)) {
      throw new WorkspaceError("forbidden", "This agent is no longer admitted for the author in Chat.");
    }
    if (connector.address !== task.endpoint) throw new WorkspaceError("forbidden", "The connector's approved address changed during this task.");
    if (!options.checkSending) throw new WorkspaceError("not_configured", "The connector's data policy is unavailable.");
    if (task.files.length && !options.authorization) throw new WorkspaceError("not_configured", "File access cannot be checked for this task.");
    const sending = request.method === "send";
    const kinds = sending && task.files.length ? ["chat", "drive"] : ["chat"];
    await options.checkSending(connector, context, kinds, sending ? { task: task.id } : {});
    const id = randomUUID();
    const base = options.origin();
    signal?.throwIfAborted();
    let body;
    if (request.method === "send") {
      const credentials = options.credentials();
      if (!credentials) throw new WorkspaceError("not_configured", "Identity cannot issue a credential for this task.");
      const reference = await credentials.reference(bindingOf(task));
      body = sendMessage({ id, messageId: request.messageId, text: request.text, taskId: request.remote, contextId: request.contextId,
        data: { task: task.id, thread: { id: task.thread, conversation: task.conversation,
          url: new URL(`/#/chat/c/${encodeURIComponent(task.conversation)}/t/${encodeURIComponent(task.thread)}`, base).href },
        files: task.files.map(file => ({ id: file, url: new URL(routes.fileLink(encodeURIComponent(file)), base).href })),
        credential: { reference, tokenEndpoint: new URL(routes.oauthToken, base).href, clientId: task.connector } } });
    } else if (request.method === "find") body = listContextTasks(id, request.contextId);
    else body = request.method === "get" ? getTask(id, request.remote) : cancelTask(id, request.remote);
    if ((await repository.connector(task.workspace, task.connector))?.version !== connector.version) {
      throw new WorkspaceError("conflict", "The connector changed while this task was being checked.");
    }
    const limit = await timeoutMs(connector);
    const at = options.now();
    const deadline = Math.min(task.deadline ?? Infinity, (task.dispatchStartedAt ?? at) + limit);
    const remaining = request.method === "cancel" || request.method === "find" ? limit : deadline - at;
    const budget = Math.min(remaining, request.timeoutMs ?? limit, limit);
    if (!(budget > 0)) throw new WorkspaceError("precondition_failed", "The agent did not finish within its time limit.");
    signal?.throwIfAborted();
    // Once the first send leaves, keep its bounded response so a concurrent cancellation can learn the remote id.
    const responseSignal = request.method === "send" && !request.remote ? undefined : signal;
    const outboundTrace = await resolveOutboundTrace(context, { allowRepositoryInheritance: false, spanSeed: `a2a-mention:${task.id}:${id}` });
    const callStartedAt = options.now();
    let answer;
    try {
      answer = await (options.transport ?? send)({ url: connector.address, method: "POST", rules: agentCardRules, timeoutMs: budget,
        headers: { [A2A_HEADER]: A2A_VERSION, accept: "application/json", "content-type": "application/json", ...outboundTrace.headers }, body: JSON.stringify(body), signal: responseSignal });
    } catch {
      const endedAt = options.now();
      await recordCrossSystemSpan(options.traces, undefined, context, {
        traceId: outboundTrace.traceId, spanId: outboundTrace.spanId, ...(outboundTrace.parentSpanId ? { parentSpanId: outboundTrace.parentSpanId } : {}),
        correlationId: outboundTrace.correlationId, traceparent: outboundTrace.traceparent,
        direction: "outbound", channel: "a2a", operationName: `a2a.mention.${request.method}`,
        connectionId: connector.id, stageTimeClass: "outside_call", failureClass: "outside_error", status: "error",
        startedAt: callStartedAt, endedAt, durationMs: Math.max(0, endedAt - callStartedAt),
        sourceResourceType: "automation.connector", sourceResourceId: connector.id,
        metadata: { actorId: context.actor.id, personalScope: true, mentionTaskId: task.id },
      }).catch(() => undefined);
      signal?.throwIfAborted();
      throw new WorkspaceError("unavailable", "The outside agent could not be reached within the connection's time limit.");
    }
    {
      const endedAt = options.now();
      const ok = answer.status >= 200 && answer.status < 300;
      await recordCrossSystemSpan(options.traces, undefined, context, {
        traceId: outboundTrace.traceId, spanId: outboundTrace.spanId, ...(outboundTrace.parentSpanId ? { parentSpanId: outboundTrace.parentSpanId } : {}),
        correlationId: outboundTrace.correlationId, traceparent: outboundTrace.traceparent,
        direction: "outbound", channel: "a2a", operationName: `a2a.mention.${request.method}`,
        connectionId: connector.id, stageTimeClass: "outside_call", ...(ok ? {} : { failureClass: "outside_error" as const }), status: ok ? "ok" : "error",
        startedAt: callStartedAt, endedAt, durationMs: Math.max(0, endedAt - callStartedAt),
        sourceResourceType: "automation.connector", sourceResourceId: connector.id,
        metadata: { httpStatus: answer.status, mentionTaskId: task.id, actorId: context.actor.id, personalScope: true },
      }).catch(() => undefined);
    }
    if (answer.status < 200 || answer.status >= 300) {
      const code = answer.status === 408 || answer.status === 429 || answer.status >= 500 ? "unavailable" : "not_configured";
      throw new WorkspaceError(code, `The outside agent returned HTTP ${answer.status}.`);
    }
    if (answer.truncated) throw new WorkspaceError("invalid_input", "The agent's response exceeds the size limit.");
    let result;
    try {
      result = request.method === "find" ? readContextTask(answerBody(answer), id, request.contextId) : readAnswer(answerBody(answer), id);
    } catch (error) {
      if (!(error instanceof NotA2a)) throw error;
      throw new WorkspaceError("invalid_input", error.message);
    }
    if (!result) throw new WorkspaceError("unavailable", "The agent has not reported the task for this mention yet.");
    if (result.kind === "error") {
      const error = errorOf(result.code);
      throw new WorkspaceError(error.code, error.message);
    }
    if ("remote" in request && request.remote && result.task !== request.remote) throw new WorkspaceError("invalid_input", "The agent answered for a different task.");
    if (result.contextId && task.remoteContext && result.contextId !== task.remoteContext) throw new WorkspaceError("invalid_input", "The agent answered for a different context.");
    const { state, text, task: remote, contextId } = result;
    return { state, text, ...(remote && { task: remote }), ...(contextId && { contextId }) };
  }

  const capability: Capability = {
    definition: { id: dispatchId, module: "automation", version: 1, kind: "command", effect: "external", execution: "inline", openWorld: true,
      idempotent: false, channels: ["automation"], leftOut: { http: workerOnly, cli: workerOnly, mcp: workerOnly }, requires: { scopes: ["read", "write"] },
      description: "Send a mention to the admitted A2A connector, follow its progress or request cancellation under its author's current grant and the organization's data policy.",
      acts: dispatchActs,
      input: { type: "object", properties: { task: { type: "string" }, files: { type: "array", items: { type: "string" } } }, required: ["task"], additionalProperties: false },
      output: { type: "object", properties: { state: { enum: agentStates }, text: { type: "string" }, task: { type: "string" }, contextId: { type: "string" } }, required: ["state", "text"] } },
    retainResult: false,
    availability(context: DispatchContext) {
      context[dispatch]?.bounded?.(context);
      return { state: "ready" };
    },
    resources(_input, context: DispatchContext) {
      const pending = context[dispatch];
      return pending?.task.reach.uses ?? [];
    },
    check(_input, context: DispatchContext) {
      context[dispatch]?.checked?.(context);
      return [];
    },
    run(input, context: DispatchContext, signal) {
      const pending = context[dispatch];
      if (!pending?.request || input.task !== pending.task.id || context.taskId !== input.task
        || context.delegation?.client !== pending.task.connector) throw new WorkspaceError("forbidden", workerOnly);
      return exchange(pending.task, pending.request, context, signal);
    },
  };

  return { capabilities: [capability], grant, admittedContext, timeoutMs,
    end: (workspace: string, id: string) => options.credentials()?.end(workspace, id),
    async consentUrl(task: MentionTask) {
      const url = await options.credentials()?.consentUrl(bindingOf(task), mentionGrantDetails(task));
      if (url?.startsWith("/#/authorize?")) return url;
    },
    async rpc(task: StoredMentionTask, author: ExecutionContext, grantId: string, request: MentionRpc, signal?: AbortSignal): Promise<Result> {
      // Identity closes the task credential on cancellation. AP2 still checks the pinned grant for the remote cleanup.
      const cleanup = task.state === "cancelled" && task.cancelPending && (request.method === "find" || request.method === "cancel");
      if (!task.reach.items.length || (cleanup ? grantId !== task.grant : !await grant(task, author, grantId))) throw noGrant();
      const caller = await withinReach(task, author, grantId);
      caller[dispatch] = { task, request };
      return await registry.execute(dispatchId, inputOf(task), caller, signal) as Result;
    } };
}
