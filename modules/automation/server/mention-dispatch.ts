import { randomUUID } from "node:crypto";
import { A2A_VERSION, agentStates, type AgentState } from "@open-workspace/automation-contracts/agents";
import { routes, type TaskCredential } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { authorizationDetailType, type AuthorizationDetail, type GrantItem } from "@open-workspace/core/grant";
import type { MentionTask } from "@open-workspace/core/mention-task";
import type { TaskReach } from "@open-workspace/core/task";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Identity } from "@open-workspace/server-core/identity";
import type { Mentionable } from "@open-workspace/server-core/mentionable";
import { token } from "@open-workspace/server-core/module";
import { A2A_HEADER, cancelTask, errorOf, getTask, NotA2a, readAnswer, sendMessage } from "./a2a.ts";
import { agentCardRules } from "./agent-card.ts";
import type { Connectors } from "./connectors.ts";
import { answerBody, send, type OutsideTransport } from "./outside.ts";
import type { AutomationRepository, Connector, StoredMentionTask } from "./repository.ts";

type TaskBinding = Omit<TaskCredential, "scopes">;
export interface TaskCredentials {
  registerTasks(read: (workspace: string, task: string) => Promise<MentionTask | undefined>): void;
  /** The task owner's grants to this connector in this workspace. */
  grantItems?(binding: TaskBinding): Promise<GrantItem[]>;
  /** Identity prepares a consent request for its registered client, including its callback and PKCE challenge. */
  consentUrl?(binding: TaskBinding, details: AuthorizationDetail[]): Promise<string | undefined>;
  reference(binding: TaskBinding): Promise<string>;
  end(workspace: string, task: string): Promise<void>;
}

/** Identity provides this service. Callers receive only a reference suitable for delivery to the agent. */
export const TASK_CREDENTIALS = token<TaskCredentials>("identity.task-credentials", "issue a one-use reference for a mention task");
const dispatchId = "automation.mentiontask.dispatch";
type GrantTarget = Pick<MentionTask, "thread" | "files">;
export function mentionGrantDetails(task: GrantTarget): AuthorizationDetail[] {
  return [
    { type: authorizationDetailType, actions: ["chat.message.get", "chat.message.send"], resource: { kind: "chat.thread", id: task.thread } },
    ...task.files.map((id): AuthorizationDetail => ({ type: authorizationDetailType, actions: ["drive.file.read"], resource: { kind: "drive.file", id } })),
  ];
}

export function mentionReach(workspace: string, thread: string, files: string[], items: readonly string[] = []): TaskReach {
  const root = { workspace, type: "chat.thread", id: thread };
  const documents = files.map(id => ({ workspace, type: "drive.file", id }));
  return { capability: dispatchId, channel: "automation", items, targets: [root, ...documents],
    uses: [{ resource: root, action: "read" }, { resource: root, action: "edit" }, ...documents.map(resource => ({ resource, action: "read" }))] };
}

export type MentionRpc = (
  | { method: "send"; text: string; messageId: string; remote?: string; contextId?: string }
  | { method: "get" | "cancel"; remote: string }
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
}

// Only the worker supplies the bound task and the pending A2A operation. Neither is accepted as wire input.
const dispatch = Symbol("mention task dispatch");
type DispatchContext = ExecutionContext & { [dispatch]?: { task: StoredMentionTask; request: MentionRpc } };
const noGrant = () => new WorkspaceError("forbidden", "The author's grant no longer covers this thread and its named files.");
const workerOnly = "Only the worker for a person's admitted mention can dispatch this task.";

export function startMentionDispatch(options: Options) {
  const { registry, repository } = options;
  async function timeoutMs(connector: Connector) {
    return Math.min(connector.timeoutMs ?? Infinity, await options.timeoutMs(connector.workspace));
  }
  async function grant(task: MentionTask, author: ExecutionContext, expectedGrant?: string) {
    if (author.actor.kind !== "person" || author.actor.agent || author.delegation || author.workspace !== task.workspace || author.actor.id !== task.author) throw noGrant();
    const credentials = options.credentials();
    if (!credentials?.grantItems) throw new WorkspaceError("not_configured", "Identity cannot check the author's grants for this mention task.");
    const found = await credentials.grantItems(bindingOf(task));
    const active = found.filter(item => !item.confirm && item.audience === undefined && item.revokedAt === undefined
      && (item.expiresAt === undefined || item.expiresAt > options.now()) && (!expectedGrant || expectedGrant === item.grant)
      && (!task.reach.items.length || task.reach.items.includes(item.id)));
    // Identity keeps one parent grant per organization, person and client.
    const id = active[0]?.grant;
    if (!id || active.some(item => item.grant !== id)) return;
    const items = new Set<string>();
    for (const detail of mentionGrantDetails(task)) {
      const resource = { workspace: task.workspace, type: detail.resource.kind, id: detail.resource.id! };
      for (const act of detail.actions) {
        let covering: GrantItem | undefined;
        for (const item of active) {
          if (!item.acts.includes(act) || item.resource.kind !== resource.type) continue;
          const match = options.authorization?.grantCovers
            ? await options.authorization.grantCovers(author, item, task.workspace, act, resource)
            : item.resource.id === resource.id;
          if (match) { covering = item; break; }
        }
        if (!covering) return;
        items.add(covering.id);
      }
    }
    return { id, items: [...items] };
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
        credential: { reference, tokenEndpoint: new URL(routes.oauthToken, base).href } } });
    } else body = request.method === "get" ? getTask(id, request.remote) : cancelTask(id, request.remote);
    if ((await repository.connector(task.workspace, task.connector))?.version !== connector.version) {
      throw new WorkspaceError("conflict", "The connector changed while this task was being checked.");
    }
    const limit = await timeoutMs(connector);
    const at = options.now();
    const deadline = Math.min(task.deadline ?? Infinity, (task.dispatchStartedAt ?? at) + limit);
    const remaining = request.method === "cancel" ? limit : deadline - at;
    const budget = Math.min(remaining, request.timeoutMs ?? limit, limit);
    if (!(budget > 0)) throw new WorkspaceError("precondition_failed", "The agent did not finish within its time limit.");
    const answer = await (options.transport ?? send)({ url: connector.address, method: "POST", rules: agentCardRules, timeoutMs: budget,
      headers: { [A2A_HEADER]: A2A_VERSION, accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body), signal })
      .catch(() => {
        signal?.throwIfAborted();
        throw new WorkspaceError("unavailable", "The outside agent could not be reached within the connection's time limit.");
      });
    if (answer.status < 200 || answer.status >= 300) {
      const code = answer.status === 408 || answer.status === 429 || answer.status >= 500 ? "unavailable" : "not_configured";
      throw new WorkspaceError(code, `The outside agent returned HTTP ${answer.status}.`);
    }
    if (answer.truncated) throw new WorkspaceError("invalid_input", "The agent's response exceeds the size limit.");
    let result;
    try { result = readAnswer(answerBody(answer), id); } catch (error) {
      if (!(error instanceof NotA2a)) throw error;
      throw new WorkspaceError("invalid_input", error.message);
    }
    if (result.kind === "error") {
      const error = errorOf(result.code);
      throw new WorkspaceError(error.code, error.message);
    }
    if (request.remote && result.task !== request.remote) throw new WorkspaceError("invalid_input", "The agent answered for a different task.");
    const { state, text, task: remote, contextId } = result;
    return { state, text, ...(remote && { task: remote }), ...(contextId && { contextId }) };
  }

  const capability: Capability = {
    definition: { id: dispatchId, module: "automation", version: 1, kind: "command", effect: "external", execution: "inline", openWorld: true,
      idempotent: false, channels: ["automation"], leftOut: { http: workerOnly, cli: workerOnly, mcp: workerOnly }, requires: { scopes: ["read", "write"] },
      description: "Send a mention to the admitted A2A connector, follow its progress or request cancellation under its author's current grant and the organization's data policy.",
      input: { type: "object", properties: { task: { type: "string" } }, required: ["task"], additionalProperties: false },
      output: { type: "object", properties: { state: { enum: agentStates }, text: { type: "string" }, task: { type: "string" }, contextId: { type: "string" } }, required: ["state", "text"] } },
    retainResult: false,
    resources(_input, context: DispatchContext) {
      const pending = context[dispatch];
      return pending?.task.files.map(id => ({ resource: { workspace: context.workspace, type: "drive.file", id }, action: "read" })) ?? [];
    },
    run(input, context: DispatchContext, signal) {
      const pending = context[dispatch];
      if (!pending || input.task !== pending.task.id || context.delegation?.task !== input.task) throw new WorkspaceError("forbidden", workerOnly);
      return exchange(pending.task, pending.request, context, signal);
    },
  };

  return { capabilities: [capability], grant, timeoutMs,
    async consentUrl(task: MentionTask) {
      const url = await options.credentials()?.consentUrl?.(bindingOf(task), mentionGrantDetails(task));
      if (!url) return;
      const target = new URL(url, options.origin());
      if (target.origin !== options.origin() || target.username || target.password) return;
      if (target.pathname === routes.oauthAuthorize || (target.pathname === "/" && target.hash.startsWith("#/authorize?"))) return target.href;
    },
    async rpc(task: StoredMentionTask, author: ExecutionContext, grantId: string, request: MentionRpc, signal?: AbortSignal): Promise<Result> {
      if (!task.reach.items.length || !await grant(task, author, grantId)) throw noGrant();
      const principal = await options.identity?.delegation?.(grantId, author.actor);
      if (principal?.kind !== "person" || principal.user.id !== task.author || principal.workspace?.id !== task.workspace
        || principal.workspace.role === "guest" || principal.via?.client !== task.connector || principal.via.grant !== grantId) throw noGrant();
      const caller: DispatchContext = { workspace: task.workspace, role: principal.workspace.role, actor: author.actor, channel: "automation",
        scopes: principal.scopes.filter(scope => scope !== "admin" && author.scopes.includes(scope)), requestId: author.requestId, taskId: task.id,
        delegation: { ...principal.via, task: task.id }, [dispatch]: { task, request } };
      return await registry.execute(dispatchId, { task: task.id }, caller, signal) as Result;
    } };
}
