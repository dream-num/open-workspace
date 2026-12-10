import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import type { UsableOperation } from "@open-workspace/automation-contracts/connectors";
import type { FlowDocument } from "@open-workspace/automation-contracts";
import {
  callbackHeaders, connectionEvents, connectionOperations, connectionSteps, type ApprovalView, type ConnectionOperation, type ConnectionProof, type ConnectionView, type UsableConnection,
} from "@open-workspace/automation-contracts/connections";
import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { auditActorAttribution, outboundAgentHeaders } from "@open-workspace/server-core/agents";
import { captureInboundTraceHeaders, createChildTraceparent } from "@open-workspace/core/trace-propagation";
import { recordCrossSystemSpan, resolveOutboundTrace, type CrossSystemTracesRepository } from "@open-workspace/server-core/trace-propagation";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { checkAddress, newSecret, verify, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { A2A_VERSION, agentSteps } from "@open-workspace/automation-contracts/agents";
import { A2A_HEADER, errorOf, getTask, hasEnded, NotA2a, readAnswer, sendMessage, type AgentAnswer } from "./a2a.ts";
import { dataKinds, notAllowed } from "./kinds.ts";
import { answerBody, createOutside, refusalOf, type OutsideTransport, type ProofSecrets } from "./outside.ts";
import type { Approval, AutomationRepository, CallbackWait, Connection, DocumentRun } from "./repository.ts";
import type { EngineStep, EngineStepInput, EngineStepResult, EngineWait } from "./runner.ts";
import type { OutsideHealthService, ProbeConnectionResult } from "./outside-health.ts";
import type { StepFinding, StepVerifier } from "./verify.ts";

/*
 * Outside connections for flows (X6; AGF-013 to AGF-015; AGT-10, AGT-11). An organization's administrators register
 * each outside service its flows may call, and nothing else is reached: a step names a connection and one of its
 * operations, never an address.
 *
 * - A connection keeps the service's address, how the workspace proves itself to it, the operations allowed, who may
 *   use it, the kinds of data it may receive and when its use waits for an administrator. Its secrets are sealed
 *   among the workspace's secrets, as the key of a connection to a model provider is (decision 0012): the key or
 *   client secret an administrator types, and a signing secret the workspace makes and shows once.
 * - `automation.connection.call` calls an operation and answers what the service said. `automation.connection.wait`
 *   calls it with an address to call back, valid once and until a time, and the run waits there: it goes on when the
 *   service calls the address with a body the step's schema takes, signed with the connection's signing secret by
 *   the Standard Webhooks scheme, as the workspace's own deliveries are (decision 0038). A second call, a late one, a
 *   wrong signature or a body that does not match is refused and recorded; when the time runs out the step answers
 *   `timeout`, for the flow to branch on.
 * - Where the connection says so, a flow's first use of it, or each run that would send data of a kind it names,
 *   waits until an administrator approves: the run says what it waits for, its owner and the administrators are told
 *   by an event, and the answer is kept with who gave it and written to the audit log.
 * - Every call is written to the audit log with the flow, whom it ran as, the connection and how it ended: never what
 *   was sent or answered.
 */

/** Where the outside service calls back: the token after it is the address's own. */
export const CALLBACK_ROUTE = "/workspace-api/automation/callbacks";
export const CALLBACK_EXPIRE = "automation.callback.expire";
/** How long callbacks signed with the secret before a rotation are still taken: a day, as deliveries' secrets overlap. */
const ROTATION_OVERLAP = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT = 30_000;
/** The most a callback's body may be: it becomes the step's output. */
export const CALLBACK_BODY_LIMIT = 1024 * 1024;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const ended = (state: DocumentRun["state"]) => state === "done" || state === "failed" || state === "cancelled" || state === "suppressed";
const adminHint = "An administrator of your organization manages connections in Admin › Apps › Connections for flows.";

export interface ConnectionSettings {
  /** The longest a step may wait for a callback, in seconds (AGF-014). */
  callbackSeconds(workspace: string): Promise<number>;
  /** Whether the organization keeps its flows to connections that run on the company's own machines. */
  privateOnly(workspace: string): Promise<boolean>;
}

export interface ConnectionsOptions {
  repository: AutomationRepository;
  secrets: SecretStore;
  events: Events;
  tasks: Tasks;
  audit?: AuditRepository;
  memberships?: Pick<Memberships, "groupsOf">;
  settings: ConnectionSettings;
  /** The run's side: waking a run that waits, and the context its work is asked for in. */
  runner: {
    wake(workspace: string, run: string): Promise<unknown>;
    runContext(run: Pick<DocumentRun, "workspace" | "actor" | "correlationId" | "event">, causation?: string): ExecutionContext;
    /** The context a run's tasks are queued in: the workspace's own for an organization's run (F3). Left out: `runContext`. */
    taskContext?(run: Pick<DocumentRun, "workspace" | "actor" | "correlationId" | "event">, causation?: string): ExecutionContext;
  };
  /** Where requests the server makes for someone else may go. */
  rules(): Promise<AddressRules>;
  /** The server's own address, which a callback's address starts with. */
  origin(): string;
  /** Whether the organization has automation on: a callback to one that turned it off is refused. */
  on?(workspace: string): Promise<boolean>;
  transport?: OutsideTransport;
  traces?: CrossSystemTracesRepository;
  outsideHealth?: () => OutsideHealthService | undefined;
  now?(): number;
  /** Waits between two reads of an outside agent's task (F4). Left out: a timer. */
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

type CreateInput = {
  name: string; description?: string; address: string; proof: ConnectionProof; secret?: string; operations?: (Omit<ConnectionOperation, "writes"> & { writes?: boolean })[];
  users?: Partial<Connection["users"]>; data?: Partial<Connection["data"]>; approval?: Partial<Connection["approval"]>; signedCallbacks?: boolean; limits?: Partial<Connection["limits"]>; enabled?: boolean;
};
type UpdateInput = Partial<Omit<CreateInput, "description" | "secret">> & { id: string; expectedVersion: number; description?: string | null; secret?: string | null };
type StepInput = { connection: string; operation: string; body?: unknown; timeoutSeconds?: number; schema?: Record<string, unknown> };
type AgentInput = { connection: string; operation: string; text: string; data?: Record<string, unknown>; contextId?: string };

export function startConnections(options: ConnectionsOptions) {
  const { repository, secrets, events, tasks, audit, settings, runner } = options;
  const now = options.now ?? Date.now;
  const outside = createOutside({ rules: options.rules, ...(options.transport ? { transport: options.transport } : {}), now });
  const ajv = new Ajv({ allErrors: false, allowUnionTypes: true, strict: false });

  const administering = (context: ExecutionContext) => {
    if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators manage the outside connections of its flows.");
  };
  const systemContext = (workspace: string, correlationId?: string): ExecutionContext =>
    ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID(), ...(correlationId ? { correlationId } : {}) });

  async function view(connection: Connection): Promise<ConnectionView> {
    const { workspace: _workspace, secretRef, signingRef: _signing, previousSigningRef: _previous, previousSigningUntil: _until, ...shown } = connection;
    // A secret that cannot be opened, or was emptied, reads as not set.
    return { ...shown, secretSet: Boolean(secretRef && await secrets.read(secretRef)) };
  }
  async function found(workspace: string, id: string, store = repository) {
    const connection = await store.connection(workspace, id);
    if (!connection) throw new WorkspaceError("not_found", `There is no connection ${id}.`, { hint: "List the organization's connections with `automation.admin.connection.list`.", hintCapabilities: ["automation.admin.connection.list"] });
    return connection;
  }
  /** Forgets a sealed secret: what its reference held is emptied. */
  const forget = async (reference: string | undefined) => { if (reference) await secrets.write("", reference); };

  async function checkedAddress(address: string, what: string) {
    const checked = new URL(await checkAddress(address.trim(), await options.rules()));
    if (checked.search || checked.hash) throw new WorkspaceError("invalid_input", `${what} takes no query and no fragment: operations are paths under it.`);
    return checked.toString().replace(/\/+$/, "");
  }
  function checkedOperations(given: CreateInput["operations"]): ConnectionOperation[] {
    const names = new Set<string>();
    return (given ?? []).map((operation) => {
      if (names.has(operation.name)) throw new WorkspaceError("invalid_input", `Two operations are named ${operation.name}. A step names an operation, so each name is used once.`);
      names.add(operation.name);
      if (operation.queryParameters?.length && !operation.secretaryRead) throw new WorkspaceError("invalid_input", "Private question query fields require an offered read.");
      if (operation.secretaryRead && (operation.method !== "GET" || operation.writes)) {
        throw new WorkspaceError("invalid_input", "Only a read-only GET can be offered for private secretary questions.");
      }
      return {
        name: operation.name, method: operation.method, path: operation.path, ...(operation.description?.trim() ? { description: operation.description.trim() } : {}),
        writes: operation.writes ?? operation.method !== "GET", ...(operation.secretaryRead ? { secretaryRead: true } : {}),
        ...(operation.queryParameters?.length && { queryParameters: operation.queryParameters }),
        ...(operation.confirmationMethod?.trim() ? { confirmationMethod: operation.confirmationMethod.trim() } : {}),
      };
    });
  }
  async function checkedProof(proof: ConnectionProof): Promise<ConnectionProof> {
    if (proof.kind === "key") return { kind: "key", ...(proof.header && proof.header.toLowerCase() !== "authorization" ? { header: proof.header } : {}) };
    if (proof.kind === "signed") return { kind: "signed" };
    if (!proof.tokenUrl?.trim() || !proof.clientId?.trim()) throw new WorkspaceError("invalid_input", "An OAuth connection needs tokenUrl, where its token is asked for, and clientId.");
    return { kind: "oauth", tokenUrl: (await checkAddress(proof.tokenUrl.trim(), await options.rules())), clientId: proof.clientId.trim(), ...(proof.scope?.trim() ? { scope: proof.scope.trim() } : {}) };
  }
  const unique = (values: string[] | undefined) => [...new Set(values ?? [])];
  const announce = (context: ExecutionContext, connection: string, change: string, fields: string[]) =>
    events.publish(context, connectionEvents.changed.type, { connection, change, fields }, { subject: connection });

  /** Whether a person may use a connection in their flows: named themselves, in a group that is, or everyone is. */
  async function usableBy(connection: Connection, user: string) {
    if (connection.users.everyone || connection.users.people.includes(user)) return true;
    if (!connection.users.groups.length || !options.memberships) return false;
    const groups = new Set(await options.memberships.groupsOf(connection.workspace, user));
    return connection.users.groups.some((group) => groups.has(group));
  }

  /** This account is explicitly shared with the caller. Per-flow approvals cannot authorize an interactive question. */
  async function mayAnswer(connection: Connection, context: ExecutionContext) {
    return connection.enabled && !connection.approval.firstUse && !connection.approval.kinds.some(kind => kind === "*" || kind === "workspace")
      && !notAllowed(["workspace"], connection.data.kinds).length && await usableBy(connection, context.actor.id)
      && (connection.data.private || !await settings.privateOnly(context.workspace));
  }
  const questionAuthorization = (account: Connection) => sha256(JSON.stringify([account.id, account.address, account.proof, account.secretRef ?? account.signingRef, account.operations]));
  const questionRead = (op: ConnectionOperation) => op.secretaryRead && op.method === "GET" && !op.writes;
  const questions = {
    async list(context: ExecutionContext): Promise<UsableOperation[]> {
      const listed: UsableOperation[] = [];
      for (const connection of await repository.connections(context.workspace)) {
        const reads = connection.operations.filter(questionRead);
        if (!reads.length || !await mayAnswer(connection, context)) continue;
        for (const operation of reads) listed.push({
          connector: "api:" + connection.id, connectorName: connection.name, connection: connection.id, kind: "organization", authorization: questionAuthorization(connection),
          operation: operation.name, ...(operation.description && { description: operation.description }), reads: true,
          input: operation.queryParameters?.length
            ? { type: "object", properties: Object.fromEntries(operation.queryParameters.map(name => [name, { type: "string" }])), required: operation.queryParameters, additionalProperties: false }
            : { type: "object", description: "Query parameters for the configured GET operation.", additionalProperties: { type: ["string", "number", "boolean"] } },
        });
      }
      return listed;
    },
    async read(context: ExecutionContext, id: string, name: string, args: Record<string, unknown>, beforeSend: (connection: Connection) => Promise<void>) {
      const connection = await repository.connection(context.workspace, id);
      const operation = connection?.operations.find(op => op.name === name && questionRead(op));
      if (!connection || !operation || context.privateSource?.authorization !== questionAuthorization(connection) || !await mayAnswer(connection, context)) throw new WorkspaceError("forbidden", "This API read is unavailable for your private secretary questions.");
      const fields = operation.queryParameters;
      if (fields?.length && (fields.some(field => typeof args[field] !== "string" || !(args[field] as string).trim()) || Object.keys(args).some(key => !fields.includes(key)))) {
        throw new WorkspaceError("invalid_input", `Provide the configured query fields: ${fields.join(", ")}.`);
      }
      if (Object.values(args).some(value => !["string", "number", "boolean"].includes(typeof value))) throw new WorkspaceError("invalid_input", "GET query parameters must be strings, numbers or booleans.");
      const authorize = async () => {
        const current = await repository.connection(context.workspace, id);
        if (!current || context.privateSource?.authorization !== questionAuthorization(current) || !await mayAnswer(current, context)) {
          throw new WorkspaceError("forbidden", "This API account changed while the request was in progress.");
        }
        await beforeSend(current);
      };
      await beforeSend(connection);
      const agentHeaders = outboundAgentHeaders(context);
      const outboundTrace = await resolveOutboundTrace(context, {
        allowRepositoryInheritance: false,
        spanSeed: `http-read:${connection.id}:${operation.name}:${context.requestId}`,
      });
      const callStart = now();
      const response = await outside.call(connection, operation, await opened(connection), {
        id: context.requestId,
        body: args,
        headers: { ...agentHeaders, ...outboundTrace.headers },
        authorize,
      });
      const callEnd = now();
      const error = refusalOf(connection, operation, response);
      await recordCrossSystemSpan(options.traces, events, context, {
        traceId: outboundTrace.traceId,
        spanId: outboundTrace.spanId,
        ...(outboundTrace.parentSpanId ? { parentSpanId: outboundTrace.parentSpanId } : {}),
        correlationId: outboundTrace.correlationId,
        traceparent: outboundTrace.traceparent,
        direction: "outbound",
        channel: "http",
        operationName: `${connection.name}.${operation.name}`,
        connectionId: connection.id,
        stageTimeClass: "outside_call",
        ...(error ? { failureClass: "outside_error" as const } : {}),
        status: error ? "error" : "ok",
        startedAt: callStart,
        endedAt: callEnd,
        durationMs: Math.max(0, callEnd - callStart),
        sourceResourceType: "automation.connection",
        sourceResourceId: connection.id,
        metadata: {
          httpStatus: response.status,
          method: operation.method,
          path: operation.path,
          actorId: context.actor.id,
          personalScope: true,
        },
      }).catch(() => undefined);
      if (error) throw error;
      await authorize();
      if (response.truncated) throw new WorkspaceError("invalid_input", "The API response exceeded the connection limit. Narrow the query and try again.");
      return { name: connection.name, data: answerBody(response) };
    },
  };

  async function opened(connection: Connection): Promise<ProofSecrets> {
    const signing = await secrets.read(connection.signingRef);
    if (!signing) {
      throw new WorkspaceError("not_configured", `${connection.name}'s signing secret cannot be opened: the server's key changed since it was sealed.`, { hint: "An administrator rotates the connection's signing secret in Admin › Apps › Connections for flows; then resume the run." });
    }
    const secret = connection.secretRef ? await secrets.read(connection.secretRef) : undefined;
    return { signing, ...(secret ? { secret } : {}) };
  }

  async function approvalView(approval: Approval, names = new Map<string, string>()): Promise<ApprovalView> {
    const connection = names.get(`c:${approval.connection}`) ?? (await repository.connection(approval.workspace, approval.connection))?.name ?? approval.connection;
    const flow = names.get(`f:${approval.flow}`) ?? (await repository.documentFlow(approval.workspace, approval.flow))?.name ?? approval.flow;
    names.set(`c:${approval.connection}`, connection);
    names.set(`f:${approval.flow}`, flow);
    return {
      id: approval.id, connection: { id: approval.connection, name: connection }, flow: { id: approval.flow, name: flow }, owner: approval.owner,
      scope: approval.scope === "flow" ? "flow" : "run", ...(approval.run ? { run: approval.run } : {}), ...(approval.kinds?.length ? { kinds: approval.kinds } : {}),
      state: approval.state, requestedAt: approval.requestedAt, ...(approval.decidedAt !== undefined ? { decidedAt: approval.decidedAt } : {}),
      ...(approval.decidedBy ? { decidedBy: approval.decidedBy } : {}), ...(approval.note ? { note: approval.note } : {}),
    };
  }

  /** Wakes the runs of a flow that wait, so that each asks again what it waited for. */
  async function wakeWaiting(workspace: string, flow: string) {
    for (const run of await repository.documentRuns(workspace, { flow, state: "waiting", limit: 200 })) await runner.wake(workspace, run.id);
  }

  const record = async (context: ExecutionContext, capability: string, outcome: "done" | ErrorCode, operation: { connection: string; connectionName?: string; flow: string; run?: string; owner: string; service?: string; ending?: string }) => {
    const attribution = auditActorAttribution(context);
    const externalService = operation.connectionName ? `http:${operation.connectionName}` : `http:${operation.connection}`;
    await audit?.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability, outcome, requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.taskId ? { taskId: context.taskId } : {}),
      ...attribution,
      externalService,
      operation: {
        connection: operation.connection, onBehalfOf: operation.owner || attribution.onBehalfOfUserId, externalService, resource: { workspace: context.workspace, type: "automation.flow", id: operation.flow },
        ...(operation.run ? { parent: { workspace: context.workspace, type: "automation.run", id: operation.run } } : {}),
        ...(operation.service ? { service: operation.service } : {}), ...(operation.ending ? { ending: operation.ending } : {}),
      },
    // The call or the answer happened either way; a record that could not be written does not undo it.
    }).catch(() => undefined);
  };

  /** What a step must pass before it may call: the connection, its operation, who uses it and what it would send. */
  async function admitted(workspace: string, actor: { id: string; name: string }, input: StepInput, definition: FlowDocument, pointer: string, task: unknown) {
    const connection = await repository.connection(workspace, input.connection);
    if (!connection) throw new WorkspaceError("not_found", `There is no connection ${input.connection} in this organization: it was never added, or it was removed.`, { hint: `${adminHint} Then choose it in the step, or resume the run.` });
    if (!connection.enabled) throw new WorkspaceError("not_enabled", `The connection ${connection.name} is turned off.`, { hint: "An administrator can turn it on in Admin › Apps › Connections for flows; then resume the run." });
    if (!await usableBy(connection, actor.id)) {
      throw new WorkspaceError("forbidden", `${actor.name} is not among the people who may use the connection ${connection.name} in their flows.`, { hint: "An administrator names who may use a connection in Admin › Apps › Connections for flows." });
    }
    const operation = connection.operations.find((entry) => entry.name === input.operation);
    if (!operation) {
      throw new WorkspaceError("forbidden", `The connection ${connection.name} does not allow the operation ${input.operation}.`, {
        detail: { operations: connection.operations.map((entry) => entry.name) }, hint: "Choose one of the connection's operations, or ask an administrator to allow this one.",
      });
    }
    if (!connection.data.private && await settings.privateOnly(workspace)) {
      throw new WorkspaceError("forbidden", `Your organization keeps its flows to services that run on its own machines (the setting automation.connectionsPrivateOnly), and ${connection.name} is not marked as one.`, { hint: "An administrator marks the connection as the company's own, or changes the setting in Admin › Apps › Flows settings." });
    }
    // A call sends its body; a message to an agent its text and data (F4).
    const given = (task as { with?: { body?: unknown; text?: unknown; data?: unknown } } | undefined)?.with;
    const body = given?.body ?? (given && (given.text !== undefined || given.data !== undefined) ? { text: given.text, data: given.data } : undefined);
    const kinds = dataKinds(definition, pointer, body);
    const refused = notAllowed(kinds, connection.data.kinds);
    if (refused.length) {
      throw new WorkspaceError("forbidden", `The connection ${connection.name} may not receive ${refused.join(", ")} data, which this step would send.`, {
        detail: { kinds: refused, allowed: connection.data.kinds }, hint: "Send other values, or ask an administrator to allow that kind of data for the connection in Admin › Apps › Connections for flows.",
      });
    }
    return { connection, operation, kinds };
  }

  /** The approval a use needs, asked for when it is not there yet: nothing when it was given, what the run waits for when not. */
  async function approvalOf(connection: Connection, run: DocumentRun, scope: string, context: ExecutionContext, kinds?: string[]): Promise<EngineWait | undefined> {
    let approval = await repository.approvalFor(run.workspace, connection.id, run.flow, scope);
    if (!approval) {
      const asked: Approval = {
        id: randomUUID(), workspace: run.workspace, connection: connection.id, flow: run.flow, scope, run: run.id, ...(kinds?.length ? { kinds } : {}),
        owner: run.actor, state: "pending", requestedAt: now(),
      };
      await repository.atomically(async (store) => {
        if (!await store.addApproval(asked)) return;
        await events.publish(context, connectionEvents.approvalRequested.type,
          { id: asked.id, connection: connection.id, flow: run.flow, owner: run.actor.id, scope: scope === "flow" ? "flow" : "run", run: run.id }, { subject: asked.id });
      });
      approval = (await repository.approvalFor(run.workspace, connection.id, run.flow, scope)) ?? asked;
    }
    if (approval.state === "approved") return undefined;
    if (approval.state === "declined") {
      throw new WorkspaceError("forbidden", `An administrator declined this flow's use of ${connection.name}${approval.note ? `: ${approval.note}` : "."}`, { hint: "Ask an administrator of your organization, or remove the step." });
    }
    const id = approval.id;
    return {
      for: "approval", connection: connection.id, approval: id,
      reason: scope === "flow" ? `Waiting for an administrator to approve this flow's use of ${connection.name}.` : `Waiting for an administrator to approve sending ${kinds?.join(", ") || "this"} data to ${connection.name} in this run.`,
      came: async () => (await repository.approval(run.workspace, id))?.state !== "pending",
    };
  }

  const expireKey = (wait: CallbackWait) => `${wait.run}:${wait.step}:expire:${wait.expiresAt}`;

  /** A step through a connection, as the engine runs it: `waits` gives the service an address and waits for its call. */
  const step = (waits: boolean): EngineStep => async (given: EngineStepInput): Promise<EngineStepResult> => {
    const { run, key, context } = given;
    const input = given.input as StepInput;
    const capability = waits ? connectionSteps.wait.id : connectionSteps.call.id;
    let known: Connection | undefined;
    try {
      const { connection, operation, kinds } = await admitted(run.workspace, run.actor, input, given.definition, given.pointer, given.task);
      known = connection;
      let wait = waits ? await repository.callbackOf(run.id, key) : undefined;
      // The call went out and was answered: what remains is the callback, or the end of its time.
      if (wait && wait.status > 0) {
        if (wait.state === "received") return { output: { state: "received", status: wait.status, body: wait.body ?? null } };
        if (wait.state === "expired") return { output: { state: "timeout", status: wait.status } };
        if (wait.state === "pending") {
          if (now() >= wait.expiresAt) {
            if (await repository.settleCallback(wait.id, "expired", now())) {
              await events.publish(context, connectionEvents.callbackExpired.type, { id: wait.id, run: run.id, flow: run.flow, connection: connection.id }, { subject: run.id });
            }
            wait = (await repository.callbackOf(run.id, key))!;
            return wait.state === "received" ? { output: { state: "received", status: wait.status, body: wait.body ?? null } } : { output: { state: "timeout", status: wait.status } };
          }
          return { waiting: waitingFor(connection, wait) };
        }
      }
      if (connection.approval.firstUse) {
        const waiting = await approvalOf(connection, run, "flow", context);
        if (waiting) return { waiting };
      }
      const sensitive = kinds.filter((kind) => connection.approval.kinds.includes(kind) || connection.approval.kinds.includes("*"));
      if (sensitive.length) {
        const waiting = await approvalOf(connection, run, `run:${run.id}:${key}`, context, sensitive);
        if (waiting) return { waiting };
      }
      const proof = await opened(connection);
      const breakerGate = await options.outsideHealth?.()?.checkBeforeFlowCall(run.workspace, connection.id, connection.name, run.id, run.task);
      if (breakerGate && !breakerGate.allow) {
        return { waiting: breakerGate.wait };
      }
      const id = `${run.id}:${key}`;
      const agentHeaders = outboundAgentHeaders(context);
      const outboundTrace = await resolveOutboundTrace(context, {
        repository: options.traces,
        allowRepositoryInheritance: true,
        flowRunId: run.id,
        spanSeed: `http:${run.id}:${key}:${now()}`,
      });
      if (!waits) {
        const callStart = now();
        let answer;
        try {
          answer = await outside.call(connection, operation, proof, {
            id,
            body: input.body,
            headers: { ...agentHeaders, ...outboundTrace.headers },
            signal: given.signal,
          });
        } catch (err) {
          const callEnd = now();
          await recordCrossSystemSpan(options.traces, events, context, {
            traceId: outboundTrace.traceId,
            spanId: outboundTrace.spanId,
            ...(outboundTrace.parentSpanId ? { parentSpanId: outboundTrace.parentSpanId } : {}),
            correlationId: outboundTrace.correlationId,
            traceparent: outboundTrace.traceparent,
            direction: "outbound",
            channel: "http",
            operationName: `${connection.name}.${operation.name}`,
            connectionId: connection.id,
            flowRunId: run.id,
            stageTimeClass: "outside_call",
            failureClass: "outside_error",
            status: "error",
            startedAt: callStart,
            endedAt: callEnd,
            durationMs: Math.max(0, callEnd - callStart),
            sourceResourceType: "automation.connection",
            sourceResourceId: connection.id,
            metadata: { flow: run.flow, stepKey: key, method: operation.method, path: operation.path },
          }).catch(() => undefined);
          await options.outsideHealth?.()?.recordInternalObservation(context, {
            connectionId: connection.id,
            ok: false,
            latencyMs: Math.max(0, callEnd - callStart),
            error: err instanceof Error ? err.message : String(err),
            ...(breakerGate?.isProbe ? { isProbe: true } : {}),
          }).catch(() => undefined);
          throw err;
        }
        const callEnd = now();
        const refusal = refusalOf(connection, operation, answer);
        await options.outsideHealth?.()?.recordInternalObservation(context, {
          connectionId: connection.id,
          ok: !refusal,
          latencyMs: Math.max(0, callEnd - callStart),
          ...(refusal ? { error: refusal.message } : {}),
          ...(answer.status === 401 || answer.status === 403 ? { credentialIssueKind: "refused_signin" as const } : {}),
          ...(breakerGate?.isProbe ? { isProbe: true } : {}),
        }).catch(() => undefined);
        await recordCrossSystemSpan(options.traces, events, context, {
          traceId: outboundTrace.traceId,
          spanId: outboundTrace.spanId,
          ...(outboundTrace.parentSpanId ? { parentSpanId: outboundTrace.parentSpanId } : {}),
          correlationId: outboundTrace.correlationId,
          traceparent: outboundTrace.traceparent,
          direction: "outbound",
          channel: "http",
          operationName: `${connection.name}.${operation.name}`,
          connectionId: connection.id,
          flowRunId: run.id,
          stageTimeClass: "outside_call",
          ...(refusal ? { failureClass: "outside_error" as const } : {}),
          status: refusal ? "error" : "ok",
          startedAt: callStart,
          endedAt: callEnd,
          durationMs: Math.max(0, callEnd - callStart),
          sourceResourceType: "automation.connection",
          sourceResourceId: connection.id,
          metadata: { httpStatus: answer.status, flow: run.flow, stepKey: key, method: operation.method, path: operation.path },
        }).catch(() => undefined);
        if (refusal) {
          await record(context, capability, isWorkspaceError(refusal) ? refusal.code : "unavailable", { connection: connection.id, connectionName: connection.name, flow: run.flow, run: run.id, owner: run.actor.id, service: operation.name, ending: String(answer.status) });
          throw Object.assign(refusal, { recorded: true });
        }
        await record(context, capability, "done", { connection: connection.id, connectionName: connection.name, flow: run.flow, run: run.id, owner: run.actor.id, service: operation.name, ending: String(answer.status) });
        return { output: { status: answer.status, body: answerBody(answer) } };
      }

      // The address is made before the call, which carries it: valid once, until its time, found by its token's hash.
      const limit = await settings.callbackSeconds(run.workspace);
      const seconds = Math.min(input.timeoutSeconds ?? limit, limit);
      const token = randomBytes(32).toString("base64url");
      const at = now();
      const made: CallbackWait = {
        id: wait?.id ?? randomUUID(), workspace: run.workspace, run: run.id, flow: run.flow, step: key, connection: connection.id, tokenHash: sha256(token), state: "pending",
        createdAt: wait?.createdAt ?? at, expiresAt: at + seconds * 1000, status: 0, ...(input.schema ? { schema: input.schema } : {}),
      };
      if (input.schema) {
        try { ajv.compile(input.schema); } catch (problem) {
          throw new WorkspaceError("invalid_input", `The schema the callback's body must match is not a JSON Schema: ${problem instanceof Error ? problem.message : String(problem)}`);
        }
      }
      await repository.putCallback(made);
      const url = `${options.origin()}${CALLBACK_ROUTE}/${token}`;
      const expires = new Date(made.expiresAt).toISOString();
      const callback = { url, expiresAt: expires };
      const sent = input.body === undefined || input.body === null ? { callback }
        : typeof input.body === "object" && !Array.isArray(input.body) ? { ...input.body as Record<string, unknown>, callback } : input.body;
      const waitCallStart = now();
      let answer;
      try {
        answer = await outside.call(connection, operation, proof, {
          id,
          body: sent,
          headers: { ...agentHeaders, ...outboundTrace.headers, [callbackHeaders.url]: url, [callbackHeaders.expires]: expires },
          signal: given.signal,
        });
      } catch (err) {
        const waitCallEnd = now();
        await recordCrossSystemSpan(options.traces, events, context, {
          traceId: outboundTrace.traceId,
          spanId: outboundTrace.spanId,
          ...(outboundTrace.parentSpanId ? { parentSpanId: outboundTrace.parentSpanId } : {}),
          correlationId: outboundTrace.correlationId,
          traceparent: outboundTrace.traceparent,
          direction: "outbound",
          channel: "http",
          operationName: `${connection.name}.${operation.name}`,
          connectionId: connection.id,
          flowRunId: run.id,
          stageTimeClass: "outside_call",
          failureClass: "outside_error",
          status: "error",
          startedAt: waitCallStart,
          endedAt: waitCallEnd,
          durationMs: Math.max(0, waitCallEnd - waitCallStart),
          sourceResourceType: "automation.connection",
          sourceResourceId: connection.id,
          metadata: { flow: run.flow, stepKey: key, waitsForCallback: true },
        }).catch(() => undefined);
        await options.outsideHealth?.()?.recordInternalObservation(context, {
          connectionId: connection.id,
          ok: false,
          latencyMs: Math.max(0, waitCallEnd - waitCallStart),
          error: err instanceof Error ? err.message : String(err),
          ...(breakerGate?.isProbe ? { isProbe: true } : {}),
        }).catch(() => undefined);
        throw err;
      }
      const waitCallEnd = now();
      const refusal = refusalOf(connection, operation, answer);
      await options.outsideHealth?.()?.recordInternalObservation(context, {
        connectionId: connection.id,
        ok: !refusal,
        latencyMs: Math.max(0, waitCallEnd - waitCallStart),
        ...(refusal ? { error: refusal.message } : {}),
        ...(answer.status === 401 || answer.status === 403 ? { credentialIssueKind: "refused_signin" as const } : {}),
        ...(breakerGate?.isProbe ? { isProbe: true } : {}),
      }).catch(() => undefined);
      await recordCrossSystemSpan(options.traces, events, context, {
        traceId: outboundTrace.traceId,
        spanId: outboundTrace.spanId,
        ...(outboundTrace.parentSpanId ? { parentSpanId: outboundTrace.parentSpanId } : {}),
        correlationId: outboundTrace.correlationId,
        traceparent: outboundTrace.traceparent,
        direction: "outbound",
        channel: "http",
        operationName: `${connection.name}.${operation.name}`,
        connectionId: connection.id,
        flowRunId: run.id,
        stageTimeClass: "outside_call",
        ...(refusal ? { failureClass: "outside_error" as const } : {}),
        status: refusal ? "error" : "ok",
        startedAt: waitCallStart,
        endedAt: waitCallEnd,
        durationMs: Math.max(0, waitCallEnd - waitCallStart),
        sourceResourceType: "automation.connection",
        sourceResourceId: connection.id,
        metadata: { httpStatus: answer.status, flow: run.flow, stepKey: key, waitsForCallback: true },
      }).catch(() => undefined);
      if (refusal) {
        await record(context, capability, isWorkspaceError(refusal) ? refusal.code : "unavailable", { connection: connection.id, connectionName: connection.name, flow: run.flow, run: run.id, owner: run.actor.id, service: operation.name, ending: String(answer.status) });
        throw Object.assign(refusal, { recorded: true });
      }
      await record(context, capability, "done", { connection: connection.id, connectionName: connection.name, flow: run.flow, run: run.id, owner: run.actor.id, service: operation.name, ending: String(answer.status) });
      // The service may have called back already, before its answer was read: the wait is read again, never written over.
      const current = (await repository.callbackOf(run.id, key))!;
      if (current.state === "pending") await repository.putCallback({ ...current, status: answer.status });
      else if (current.state === "received") {
        await repository.putCallback({ ...current, status: answer.status });
        return { output: { state: "received", status: answer.status, body: current.body ?? null } };
      }
      const waiting = { ...made, status: answer.status };
      await tasks.enqueue(CALLBACK_EXPIRE, { run: run.id, step: key }, (runner.taskContext ?? runner.runContext)(run, run.id), { idempotencyKey: expireKey(waiting), runAfter: waiting.expiresAt, priority: "batch" });
      return { waiting: waitingFor(connection, waiting) };
    } catch (problem) {
      // A step that never got an answer is recorded as well, with why: the connection missing, off, not allowed, or out of reach.
      if ((isWorkspaceError(problem) || problem instanceof RetryLater) && !(problem as { recorded?: boolean }).recorded) {
        await record(context, capability, isWorkspaceError(problem) ? problem.code : "unavailable", { connection: known?.id ?? input.connection, flow: run.flow, run: run.id, owner: run.actor.id, service: input.operation });
      }
      throw problem;
    }
  };


  const sleep = options.sleep ?? ((ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  }));

  /**
   * Sends a message to an outside agent over A2A (F4), through the connection it was registered as: the connection's
   * address, proof, users, kinds of data and approvals hold as for any call. The agent's answer is read for A2A 1.0's
   * shapes alone; a task that has not finished is read again until the connection's time limit, then answered as it
   * stands. The output is data for later steps, never instructions.
   */
  const agent: EngineStep = async (given: EngineStepInput): Promise<EngineStepResult> => {
    const { run, key, context } = given;
    const input = given.input as AgentInput;
    const capability = agentSteps.send.id;
    let known: Connection | undefined;
    try {
      const { connection, operation, kinds } = await admitted(run.workspace, run.actor, input, given.definition, given.pointer, given.task);
      known = connection;
      if (operation.method !== "POST") {
        throw new WorkspaceError("invalid_input", `The operation ${operation.name} of ${connection.name} is a ${operation.method}; an A2A message is a POST to the agent's JSON-RPC address.`, { hint: "Choose the operation that is the agent's endpoint, or ask an administrator to add one in Admin › Apps › Connections for flows." });
      }
      if (connection.approval.firstUse) {
        const waiting = await approvalOf(connection, run, "flow", context);
        if (waiting) return { waiting };
      }
      const sensitive = kinds.filter((kind) => connection.approval.kinds.includes(kind) || connection.approval.kinds.includes("*"));
      if (sensitive.length) {
        const waiting = await approvalOf(connection, run, `run:${run.id}:${key}`, context, sensitive);
        if (waiting) return { waiting };
      }
      const proof = await opened(connection);
      const breakerGate = await options.outsideHealth?.()?.checkBeforeFlowCall(run.workspace, connection.id, connection.name, run.id, run.task);
      if (breakerGate && !breakerGate.allow) {
        return { waiting: breakerGate.wait };
      }
      const id = `${run.id}:${key}`;
      const agentHeaders = outboundAgentHeaders(context);
      const started = now();
      let attempt = 0;
      let probePending = Boolean(breakerGate?.isProbe);
      const ask = async (body: unknown, requestId: string): Promise<AgentAnswer> => {
        const isProbeCall = probePending;
        probePending = false;
        const a2aTrace = await resolveOutboundTrace(context, {
          repository: options.traces,
          allowRepositoryInheritance: true,
          flowRunId: run.id,
          spanSeed: `a2a:${run.id}:${key}:${attempt}`,
        });
        const callStart = now();
        let answer;
        try {
          answer = await outside.call(connection, operation, proof, {
            id: `${id}:${attempt++}`,
            body,
            headers: { ...agentHeaders, ...a2aTrace.headers, [A2A_HEADER]: A2A_VERSION },
            signal: given.signal,
          });
        } catch (err) {
          const callEnd = now();
          await recordCrossSystemSpan(options.traces, events, context, {
            traceId: a2aTrace.traceId,
            spanId: a2aTrace.spanId,
            ...(a2aTrace.parentSpanId ? { parentSpanId: a2aTrace.parentSpanId } : {}),
            correlationId: a2aTrace.correlationId,
            traceparent: a2aTrace.traceparent,
            direction: "outbound",
            channel: "a2a",
            operationName: `a2a.${connection.name}.${operation.name}`,
            connectionId: connection.id,
            flowRunId: run.id,
            stageTimeClass: "outside_call",
            failureClass: "outside_error",
            status: "error",
            startedAt: callStart,
            endedAt: callEnd,
            durationMs: Math.max(0, callEnd - callStart),
            sourceResourceType: "automation.connection",
            sourceResourceId: connection.id,
            metadata: { flow: run.flow, stepKey: key },
          }).catch(() => undefined);
          await options.outsideHealth?.()?.recordInternalObservation(context, {
            connectionId: connection.id,
            ok: false,
            latencyMs: Math.max(0, callEnd - callStart),
            error: err instanceof Error ? err.message : String(err),
            ...(isProbeCall ? { isProbe: true } : {}),
          }).catch(() => undefined);
          throw err;
        }
        const callEnd = now();
        const refusal = refusalOf(connection, operation, answer);
        await options.outsideHealth?.()?.recordInternalObservation(context, {
          connectionId: connection.id,
          ok: !refusal,
          latencyMs: Math.max(0, callEnd - callStart),
          ...(refusal ? { error: refusal.message } : {}),
          ...(answer.status === 401 || answer.status === 403 ? { credentialIssueKind: "refused_signin" as const } : {}),
          ...(isProbeCall ? { isProbe: true } : {}),
        }).catch(() => undefined);
        await recordCrossSystemSpan(options.traces, events, context, {
          traceId: a2aTrace.traceId,
          spanId: a2aTrace.spanId,
          ...(a2aTrace.parentSpanId ? { parentSpanId: a2aTrace.parentSpanId } : {}),
          correlationId: a2aTrace.correlationId,
          traceparent: a2aTrace.traceparent,
          direction: "outbound",
          channel: "a2a",
          operationName: `a2a.${connection.name}.${operation.name}`,
          connectionId: connection.id,
          flowRunId: run.id,
          stageTimeClass: "outside_call",
          ...(refusal ? { failureClass: "outside_error" as const } : {}),
          status: refusal ? "error" : "ok",
          startedAt: callStart,
          endedAt: callEnd,
          durationMs: Math.max(0, callEnd - callStart),
          sourceResourceType: "automation.connection",
          sourceResourceId: connection.id,
          metadata: { httpStatus: answer.status, flow: run.flow, stepKey: key },
        }).catch(() => undefined);
        if (refusal) {
          await record(context, capability, isWorkspaceError(refusal) ? refusal.code : "unavailable", { connection: connection.id, connectionName: connection.name, flow: run.flow, run: run.id, owner: run.actor.id, service: operation.name, ending: String(answer.status) });
          throw Object.assign(refusal, { recorded: true });
        }
        try { return readAnswer(answerBody(answer), requestId); } catch (problem) {
          if (!(problem instanceof NotA2a)) throw problem;
          await record(context, capability, "invalid_input", { connection: connection.id, connectionName: connection.name, flow: run.flow, run: run.id, owner: run.actor.id, service: operation.name, ending: "not_a2a" });
          throw Object.assign(new WorkspaceError("not_configured", `${connection.name} did not answer as an A2A ${A2A_VERSION} agent: ${problem.message}`, { hint: "An administrator checks that the connection's operation is the agent's A2A endpoint in Admin › Apps › Connections for flows." }), { recorded: true });
        }
      };
      const failed = async (code: number) => {
        const { code: workspaceCode, message } = errorOf(code);
        await record(context, capability, workspaceCode, { connection: connection.id, connectionName: connection.name, flow: run.flow, run: run.id, owner: run.actor.id, service: operation.name, ending: String(code) });
        if (workspaceCode === "unavailable") throw Object.assign(new RetryLater(`${connection.name}: ${message}`, 30_000, { unavailable: true }), { recorded: true });
        throw Object.assign(new WorkspaceError(workspaceCode, `${connection.name}: ${message}`, { hint: "Check what the step sends, or ask an administrator to check the connection." }), { recorded: true });
      };
      // The message's id is the run's and the step's, so that an agent can tell a message sent again after a failure.
      let answer = await ask(sendMessage({ id, messageId: id, text: input.text, ...(input.data ? { data: input.data } : {}), ...(input.contextId ? { contextId: input.contextId } : {}) }), id);
      if (answer.kind === "error") return await failed(answer.code);
      // A task that has not finished is read again, more slowly each time, within the connection's time limit.
      let pause = 1000;
      while (!hasEnded(answer.state) && answer.task && now() + pause < started + connection.limits.timeoutMs && !given.signal.aborted) {
        await sleep(pause, given.signal);
        pause = Math.min(pause * 2, 5000);
        const next = await ask(getTask(`${id}:get`, answer.task), `${id}:get`);
        if (next.kind === "error") return await failed(next.code);
        answer = next;
      }
      await record(context, capability, "done", { connection: connection.id, connectionName: connection.name, flow: run.flow, run: run.id, owner: run.actor.id, service: operation.name, ending: answer.state });
      return { output: { state: answer.state, ...(answer.task ? { task: answer.task } : {}), ...(answer.contextId ? { contextId: answer.contextId } : {}), text: answer.text, data: answer.data } };
    } catch (problem) {
      if ((isWorkspaceError(problem) || problem instanceof RetryLater) && !(problem as { recorded?: boolean }).recorded) {
        await record(context, capability, isWorkspaceError(problem) ? problem.code : "unavailable", { connection: known?.id ?? input.connection, flow: run.flow, run: run.id, owner: run.actor.id, service: input.operation });
      }
      throw problem;
    }
  };

  const waitingFor = (connection: Connection, wait: CallbackWait): EngineWait => ({
    for: "callback", connection: connection.id, until: wait.expiresAt, reason: `Waiting for ${connection.name} to call back.`,
    came: async () => { const current = await repository.callbackOf(wait.run, wait.step); return !current || current.state !== "pending" || now() >= current.expiresAt; },
  });

  // When a wait's time runs out, the run goes on along its timeout branch. The task is kept with the queues, so a
  // restart loses no wait (EVT-04).
  tasks.define({
    kind: CALLBACK_EXPIRE, queue: "automation", maxAttempts: 50,
    description: "Ends a flow step's wait for a callback when its time has run out, and lets the run go on.",
    async run(input: { run: string; step: string }, { context }) {
      const wait = await repository.callbackOf(input.run, input.step);
      if (!wait || wait.workspace !== context.workspace) return { skipped: "The wait is no longer kept." };
      if (wait.state === "pending") {
        const left = wait.expiresAt - now();
        if (left > 0) throw new RetryLater("The wait's time has not run out yet.", left);
        if (await repository.settleCallback(wait.id, "expired", now())) {
          await events.publish(context, connectionEvents.callbackExpired.type, { id: wait.id, run: wait.run, flow: wait.flow, connection: wait.connection }, { subject: wait.run });
          await options.outsideHealth?.()?.recordInternalObservation(context, {
            connectionId: wait.connection,
            ok: false,
            overdueCallbackDelta: 1,
            error: "Callback timed out waiting for outside service.",
          }).catch(() => undefined);
        }
      }
      await runner.wake(wait.workspace, wait.run);
      return { state: (await repository.callbackOf(input.run, input.step))?.state ?? "expired" };
    },
  });

  /**
   * An outside service calls a waiting step's address. Who is calling is asked as an outside service can answer: the
   * address's token, which only the service was given, and the signature of the connection's signing secret over the
   * id, the time and the body. Answers the HTTP status and the body to send.
   */
  async function receive(token: string, headers: Record<string, string | string[] | undefined>, raw: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const wait = await repository.callbackByToken(sha256(token));
    if (!wait) return { status: 404, body: { code: "not_found", message: "There is no such callback address." } };
    if (options.on && !await options.on(wait.workspace)) return { status: 403, body: { code: "not_enabled", message: "The organization has turned its flows off." } };
    const at = now();
    const run = await repository.documentRun(wait.workspace, wait.run);
    const connection = await repository.connection(wait.workspace, wait.connection);
    const context = systemContext(wait.workspace, run?.correlationId);
    const refuse = async (status: number, code: ErrorCode, reason: "signature" | "used" | "late" | "body" | "cancelled", message: string) => {
      await record(context, "automation.callback.refused", code, { connection: wait.connection, flow: wait.flow, run: wait.run, owner: run?.actor.id ?? SYSTEM_ACTOR.id, ending: reason });
      await events.publish(context, connectionEvents.callbackRefused.type, { id: wait.id, run: wait.run, flow: wait.flow, connection: wait.connection, reason }, { subject: wait.run });
      return { status, body: { code, message } };
    };
    if (!connection) return refuse(410, "not_found", "cancelled", "The connection this address was made for was removed.");
    if (connection.signedCallbacks) {
      const candidates = [connection.signingRef, ...(connection.previousSigningRef && (connection.previousSigningUntil ?? 0) > at ? [connection.previousSigningRef] : [])];
      const opened = (await Promise.all(candidates.map((reference) => secrets.read(reference)))).filter((secret): secret is string => Boolean(secret));
      if (!opened.some((secret) => verify(secret, headers, raw, at))) {
        return refuse(401, "unauthenticated", "signature", "The callback is not signed with the connection's signing secret, or its time is more than five minutes off.");
      }
    }
    if (wait.state === "received") return refuse(409, "conflict", "used", "This address was called already: it is valid once.");
    if (wait.state === "expired" || (wait.state === "pending" && at >= wait.expiresAt)) {
      // The time ran out before the task that ends the wait came round: the wait ends now, and the run goes on.
      if (wait.state === "pending" && await repository.settleCallback(wait.id, "expired", at)) {
        await events.publish(context, connectionEvents.callbackExpired.type, { id: wait.id, run: wait.run, flow: wait.flow, connection: wait.connection }, { subject: wait.run });
        await runner.wake(wait.workspace, wait.run);
      }
      return refuse(410, "precondition_failed", "late", "This address expired: the step no longer waits for it.");
    }
    if (wait.state === "cancelled" || !run || ended(run.state)) {
      await repository.settleCallback(wait.id, "cancelled", at);
      return refuse(410, "precondition_failed", "cancelled", "The run that waited at this address has ended.");
    }
    let body: unknown = null;
    if (raw.trim()) {
      try { body = JSON.parse(raw); } catch { return refuse(400, "invalid_input", "body", "The callback's body is not JSON."); }
    }
    if (wait.schema) {
      const valid = ajv.compile(wait.schema);
      if (!valid(body)) return refuse(400, "invalid_input", "body", `The callback's body does not match what the step waits for: ${ajv.errorsText(valid.errors, { dataVar: "body" })}.`);
    }
    if (!await repository.settleCallback(wait.id, "received", at, body)) return refuse(409, "conflict", "used", "This address was called already: it is valid once.");
    {
      const inboundTrace = captureInboundTraceHeaders(headers);
      const correlationId = run.correlationId ?? inboundTrace.correlationId ?? wait.run;
      const cbTrace = createChildTraceparent({
        ...(inboundTrace.traceparent ? { traceparent: inboundTrace.traceparent } : {}),
        correlationId,
        spanSeed: `callback:${wait.id}:${at}`,
      });
      await recordCrossSystemSpan(options.traces, events, { ...context, correlationId, traceparent: cbTrace.traceparent }, {
        traceId: cbTrace.traceId,
        spanId: cbTrace.spanId,
        ...(cbTrace.parentSpanId ? { parentSpanId: cbTrace.parentSpanId } : {}),
        correlationId,
        traceparent: cbTrace.traceparent,
        direction: "inbound",
        channel: "webhook",
        operationName: `callback.received:${connection.name}`,
        connectionId: wait.connection,
        flowRunId: wait.run,
        stageTimeClass: "waiting_for_outside_system",
        status: "ok",
        startedAt: wait.createdAt,
        endedAt: at,
        durationMs: Math.max(0, at - wait.createdAt),
        sourceResourceType: "automation.connection",
        sourceResourceId: wait.connection,
        metadata: { callbackId: wait.id, flow: wait.flow },
      }).catch(() => undefined);
    }
    await record(context, "automation.callback.received", "done", { connection: wait.connection, flow: wait.flow, run: wait.run, owner: run.actor.id });
    await events.publish(context, connectionEvents.callbackReceived.type, { id: wait.id, run: wait.run, flow: wait.flow, connection: wait.connection }, { subject: wait.run });
    await runner.wake(wait.workspace, wait.run);
    return { status: 202, body: { accepted: true } };
  }

  /** What the checks before turning a flow on find at a step through a connection, as its owner (FLW-020). */
  const verifyStep: StepVerifier = async (context, definition, pointer, task, flow) => {
    const input = ((task as { with?: Record<string, unknown> }).with ?? {});
    const findings: StepFinding[] = [];
    for (const field of ["connection", "operation"] as const) {
      if (typeof input[field] === "string" && /^\s*\$\{/.test(input[field] as string)) {
        findings.push({ severity: "error", code: "connection_named", message: `A step names its ${field} itself: it is not worked out while the flow runs.`, fix: `Choose the ${field} in the step.`, path: `/${field}` });
      }
    }
    if (findings.length || typeof input.connection !== "string" || typeof input.operation !== "string") return findings;
    try {
      const { connection, kinds } = await admitted(context.workspace, context.actor, input as StepInput, definition, pointer, task);
      const limit = await settings.callbackSeconds(context.workspace);
      if (typeof input.timeoutSeconds === "number" && input.timeoutSeconds > limit) {
        findings.push({ severity: "warning", code: "callback_time", message: `Your organization lets a step wait ${limit} seconds for a callback at most; this step asks for ${input.timeoutSeconds}.`, fix: "It will wait as long as the organization allows.", path: "/timeoutSeconds" });
      }
      const approved = flow ? (await repository.approvalFor(context.workspace, connection.id, flow, "flow"))?.state === "approved" : false;
      if (connection.approval.firstUse && !approved) {
        findings.push({ severity: "warning", code: "approval_needed", message: `An administrator has to approve this flow's use of ${connection.name}: its first run waits until one does.`, fix: "Turn the flow on and run it; the administrators are told." });
      }
      const sensitive = kinds.filter((kind) => connection.approval.kinds.includes(kind) || connection.approval.kinds.includes("*"));
      if (sensitive.length) {
        findings.push({ severity: "warning", code: "approval_each_run", message: `Each run waits for an administrator to approve sending ${sensitive.join(", ")} data to ${connection.name}.`, fix: "Send other values, or leave it to the administrators." });
      }
    } catch (problem) {
      if (!isWorkspaceError(problem)) throw problem;
      const { hint } = problem.toBody();
      findings.push({ severity: "error", code: `connection_${problem.code}`, message: problem.message, fix: hint ?? adminHint, path: "/connection" });
    }
    return findings;
  };

  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const base = { version: 1, module: "automation", execution: "inline", openWorld: false } as const;
  const administrative = { ...base, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true } as const;
  const look = { ...administrative, kind: "query", effect: "none", idempotent: true, audited: true, requires: { scopes: ["read"] } } as const;
  const change = { ...administrative, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;
  const ops = connectionOperations;
  const notAStep = "Not a step of flows: flows call through connections, they do not look them up or manage them.";
  const stepOnly = {
    http: "A call through a connection is a step of a flow: it runs as the flow's owner under the connection's rules and approvals, which need a run to apply to. A program makes a flow with this step and runs it (automation.flow.create, automation.flow.run).",
    mcp: "A call through a connection is a step of a flow: it runs as the flow's owner under the connection's rules and approvals, which need a run to apply to. An agent makes a flow with this step and runs it (automation_flow_create, automation_flow_run).",
    cli: "A call through a connection is a step of a flow: it runs as the flow's owner under the connection's rules and approvals, which need a run to apply to. Make a flow with this step and run it (openworkspace automation flow create, run).",
  } as const;
  const outsideRun = () => { throw new WorkspaceError("unsupported", "A call through a connection runs as a step of a flow kept as a file.", { hint: "Make a flow with this step with `automation.flow.create` and run it with `automation.flow.run`.", hintCapabilities: ["automation.flow.create", "automation.flow.run"] }); };

  const capabilities: Capability[] = [
    capability<Record<string, never>>({
      ...look, id: ops.adminList.id, input: ops.adminList.input, output: ops.adminList.output,
      acts: [{ act: "read", resource: "automation.connection" }],
      description: "The outside services the organization's flows may call, for its administrators: each connection with its address, how the workspace proves itself, its operations, who may use it, the kinds of data it may receive, when its use waits for approval, whether it is on and how its last test went. A secret is only said to be set.",
    }, async (_input, context) => {
      administering(context);
      return Promise.all((await repository.connections(context.workspace)).map(view));
    }),

    capability<CreateInput>({
      ...change, idempotent: false, oneTimeResult: true, id: ops.adminCreate.id, input: ops.adminCreate.input, output: ops.adminCreate.output,
      acts: [{ act: "create", resource: "automation.connection", undo: "automation.admin.connection.remove" }],
      description: "Registers an outside service the organization's flows may call: its https address, its proof (a key, signed requests, or OAuth client credentials) whose secret is sealed and never shown again, the operations allowed, who may use it, the kinds of data it may receive and whether a flow's first use waits for approval. Answers the connection and, this once, the signing secret the service signs its callbacks with.",
    }, async (input, context) => {
      administering(context);
      const name = input.name.trim();
      if (!name) throw new WorkspaceError("invalid_input", "A connection needs a name.");
      const address = await checkedAddress(input.address, "A connection's address");
      const proof = await checkedProof(input.proof);
      const secret = input.secret?.trim();
      if (proof.kind === "signed" && secret) throw new WorkspaceError("invalid_input", "A signed connection takes no secret: the workspace makes its signing secret and answers it once.");
      if (proof.kind !== "signed" && !secret) throw new WorkspaceError("invalid_input", proof.kind === "key" ? "A connection proved by a key needs the key, as secret." : "An OAuth connection needs the client's secret, as secret.");
      const operations = checkedOperations(input.operations);
      const signingSecret = newSecret();
      const signingRef = await secrets.write(signingSecret);
      const secretRef = secret ? await secrets.write(secret) : undefined;
      const at = now();
      const connection: Connection = {
        id: `cn${randomBytes(6).toString("hex")}`, workspace: context.workspace, name, ...(input.description?.trim() ? { description: input.description.trim() } : {}), address, proof,
        ...(secretRef ? { secretRef } : {}), signingRef, operations,
        users: { everyone: input.users?.everyone ?? false, people: unique(input.users?.people), groups: unique(input.users?.groups) },
        data: { kinds: unique(input.data?.kinds), private: input.data?.private ?? false, ...(input.data?.region?.trim() ? { region: input.data.region.trim() } : {}) },
        // Unless the administrator says otherwise, a flow's first use waits for one of them.
        approval: { firstUse: input.approval?.firstUse ?? true, kinds: unique(input.approval?.kinds) },
        signedCallbacks: input.signedCallbacks ?? true,
        limits: { timeoutMs: input.limits?.timeoutMs ?? DEFAULT_TIMEOUT, ...(input.limits?.callsPerMinute ? { callsPerMinute: input.limits.callsPerMinute } : {}) },
        enabled: input.enabled ?? true, version: 1, createdAt: at, changedAt: at, changedBy: context.actor.id,
      };
      try {
        await repository.atomically(async (store) => {
          await store.putConnection(connection);
          await announce(context, connection.id, "created", []);
        });
      } catch (error) {
        await forget(signingRef);
        await forget(secretRef);
        throw error;
      }
      return { ...await view(connection), signingSecret };
    }),

    capability<UpdateInput>({
      ...change, id: ops.adminUpdate.id, input: ops.adminUpdate.input, output: ops.adminUpdate.output,
      acts: [{ act: "edit", resource: "automation.connection", target: "id" }],
      description: "Changes a connection, against the version it was read at: its name, address, proof, secret (a new one is sealed; null forgets it), operations, who may use it, the kinds of data it may receive, when its use waits for approval, its limits, or whether it is on. A connection that is turned off stops the steps that call through it, with the reason. Answers the connection as it is now.",
    }, async (input, context) => {
      administering(context);
      const { id, expectedVersion, ...fields } = input;
      const address = fields.address !== undefined ? await checkedAddress(fields.address, "A connection's address") : undefined;
      const proof = fields.proof !== undefined ? await checkedProof(fields.proof) : undefined;
      const operations = fields.operations !== undefined ? checkedOperations(fields.operations) : undefined;
      // A new secret is sealed under a reference of its own before the change, which the secrets' store cannot join;
      // the old one is forgotten once the change is kept, and the new one if it is not.
      const sealed = fields.secret?.trim() ? await secrets.write(fields.secret.trim()) : undefined;
      let before: Connection;
      let changed: Connection;
      try {
        [before, changed] = await repository.atomically(async (store) => {
          const current = await found(context.workspace, id, store);
          if (current.version !== expectedVersion) {
            throw new WorkspaceError("conflict", `The connection ${current.name} was changed by someone else since it was read (version ${current.version}, read at ${expectedVersion}). Read it again before saving.`);
          }
          const next: Connection = { ...current, version: current.version + 1, changedAt: now(), changedBy: context.actor.id };
          if (fields.name !== undefined) { if (!fields.name.trim()) throw new WorkspaceError("invalid_input", "A connection needs a name."); next.name = fields.name.trim(); }
          if (fields.description !== undefined) { if (fields.description?.trim()) next.description = fields.description.trim(); else delete next.description; }
          if (address !== undefined) next.address = address;
          if (proof !== undefined) next.proof = proof;
          if (fields.secret !== undefined) { if (sealed) next.secretRef = sealed; else delete next.secretRef; }
          if (next.proof.kind === "signed") {
            if (sealed) throw new WorkspaceError("invalid_input", "A signed connection takes no secret.");
            delete next.secretRef;
          } else if (!next.secretRef) {
            throw new WorkspaceError("invalid_input", next.proof.kind === "key" ? "A connection proved by a key needs the key, as secret." : "An OAuth connection needs the client's secret, as secret.");
          }
          // A kept secret goes only where it was given for: whoever moves a connection, or changes where its token is
          // asked for, gives the secret again, so it cannot be sent to a server of their choosing without being known.
          const where = (connection: Connection) => `${connection.address} ${connection.proof.kind} ${connection.proof.kind === "oauth" ? connection.proof.tokenUrl : connection.proof.kind === "key" ? connection.proof.header ?? "" : ""}`;
          if (where(next) !== where(current) && next.secretRef && next.secretRef === current.secretRef) {
            throw new WorkspaceError("invalid_input", "A connection that moves to another address, or proves itself another way, needs its secret again: a kept secret is sent only where it was given for.");
          }
          if (operations !== undefined) next.operations = operations;
          if (fields.users !== undefined) next.users = { everyone: fields.users.everyone ?? current.users.everyone, people: fields.users.people ? unique(fields.users.people) : current.users.people, groups: fields.users.groups ? unique(fields.users.groups) : current.users.groups };
          if (fields.data !== undefined) {
            const region = fields.data.region !== undefined ? fields.data.region.trim() : current.data.region;
            next.data = { kinds: fields.data.kinds ? unique(fields.data.kinds) : current.data.kinds, private: fields.data.private ?? current.data.private, ...(region ? { region } : {}) };
          }
          if (fields.approval !== undefined) next.approval = { firstUse: fields.approval.firstUse ?? current.approval.firstUse, kinds: fields.approval.kinds ? unique(fields.approval.kinds) : current.approval.kinds };
          if (fields.signedCallbacks !== undefined) next.signedCallbacks = fields.signedCallbacks;
          if (fields.limits !== undefined) {
            const callsPerMinute = fields.limits.callsPerMinute ?? current.limits.callsPerMinute;
            next.limits = { timeoutMs: fields.limits.timeoutMs ?? current.limits.timeoutMs, ...(callsPerMinute ? { callsPerMinute } : {}) };
          }
          if (fields.enabled !== undefined) next.enabled = fields.enabled;
          await store.putConnection(next);
          await announce(context, id, "updated", Object.keys(fields));
          return [current, next] as const;
        });
      } catch (error) {
        await forget(sealed);
        throw error;
      }
      if (before.secretRef && before.secretRef !== changed.secretRef) await forget(before.secretRef);
      outside.forget(id);
      return view(changed);
    }),

    capability<{ id: string }>({
      ...change, effect: "destructive", id: ops.adminRemove.id, input: ops.adminRemove.input, output: ops.adminRemove.output,
      acts: [{ act: "delete", resource: "automation.connection", target: "id" }],
      description: "Removes a connection, forgets its secrets and the approvals given for it. Flows that name it stop at that step with the reason, and fail their checks until the step is changed. Answers with the id removed.",
    }, async ({ id }, context) => {
      administering(context);
      const [removed, waiting] = await repository.atomically(async (store) => {
        const connection = await found(context.workspace, id, store);
        const flows = [...new Set((await store.approvals(context.workspace, { connection: id, state: "pending" })).map((approval) => approval.flow))];
        await store.removeConnection(context.workspace, id);
        await announce(context, id, "removed", []);
        return [connection, flows] as const;
      });
      await forget(removed.secretRef);
      await forget(removed.signingRef);
      await forget(removed.previousSigningRef);
      outside.forget(id);
      // The runs that waited for its approval are told at once that it is gone.
      for (const flow of waiting) await wakeWaiting(context.workspace, flow);
      return { removed: id };
    }),

    capability<{ id: string; operation?: string }>({
      ...change, idempotent: false, effect: "external", openWorld: true, id: ops.adminTest.id, input: ops.adminTest.input, output: ops.adminTest.output,
      acts: [{ act: "test_connection", resource: "automation.connection", target: "id", reaches: ["outside"] }],
      description: "Tests a connection: asks the service's address, or one of its operations that reads, with the connection's proof, and records whether it answered and took the proof. Sends no data of the organization. Answers ok with the status, or why not, and the connection with its health.",
    }, async ({ id, operation: name }, context) => {
      administering(context);
      const connection = await found(context.workspace, id);
      const named = name ? connection.operations.find((entry) => entry.name === name) : undefined;
      if (name && !named) throw new WorkspaceError("invalid_input", `The connection ${connection.name} has no operation ${name}.`, { detail: { operations: connection.operations.map((entry) => entry.name) } });
      if (named && named.method !== "GET") throw new WorkspaceError("invalid_input", `A test only reads: ${named.name} is a ${named.method}. Name an operation that is a GET, or none.`);
      const operation: ConnectionOperation = named ?? { name: "test", method: "GET", path: "", writes: false };
      let outcome: { ok: boolean; status?: number; message?: string };
      try {
        const testTrace = await resolveOutboundTrace(context, { repository: options.traces, spanSeed: `test:${connection.id}:${now()}` });
        const answer = await outside.call(connection, operation, await opened(connection), { id: `test:${randomUUID()}`, headers: testTrace.headers });
        const refused = answer.status === 401 || answer.status === 403;
        outcome = refused ? { ok: false, status: answer.status, message: `The service refused the workspace's proof (${answer.status}).` }
          : answer.status >= 500 ? { ok: false, status: answer.status, message: `The service failed (${answer.status}).` }
          : { ok: true, status: answer.status };
      } catch (error) {
        outcome = { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      const tested = await repository.atomically(async (store) => {
        const current = await found(context.workspace, id, store);
        const next: Connection = { ...current, health: { at: now(), ok: outcome.ok, ...(outcome.status !== undefined ? { status: outcome.status } : {}), ...(outcome.message ? { message: outcome.message } : {}) } };
        await store.putConnection(next);
        await announce(context, id, "tested", ["health"]);
        return next;
      });
      return { ...outcome, connection: await view(tested) };
    }),

    capability<{ id: string }>({
      ...change, idempotent: false, oneTimeResult: true, id: ops.adminRotate.id, input: ops.adminRotate.input, output: ops.adminRotate.output,
      acts: [{ act: "rotate", resource: "automation.connection", target: "id" }],
      description: "Makes a connection a new signing secret and answers it this once, with the connection. Requests of a signed connection are signed with the new one at once; callbacks signed with the one before are still taken for a day, so the service can change over.",
    }, async ({ id }, context) => {
      administering(context);
      const signingSecret = newSecret();
      const signingRef = await secrets.write(signingSecret);
      let before: Connection;
      let rotated: Connection;
      try {
        [before, rotated] = await repository.atomically(async (store) => {
          const current = await found(context.workspace, id, store);
          const at = now();
          const next: Connection = { ...current, signingRef, previousSigningRef: current.signingRef, previousSigningUntil: at + ROTATION_OVERLAP, version: current.version + 1, changedAt: at, changedBy: context.actor.id };
          await store.putConnection(next);
          await announce(context, id, "rotated", ["signingSecret"]);
          return [current, next] as const;
        });
      } catch (error) {
        await forget(signingRef);
        throw error;
      }
      await forget(before.previousSigningRef);
      return { ...await view(rotated), signingSecret };
    }),

    capability<Record<string, never>>({
      ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, channels: ["http", "mcp", "cli"], leftOut: { automation: notAStep },
      id: ops.list.id, acts: [{ act: "read", resource: "automation.connection" }], input: ops.list.input, output: ops.list.output,
      description: "The outside connections the caller may use in their flows: each with its id, its name, the operations a step may name with what each does and whether it writes, and whether a flow's first use waits for an administrator's approval. A step calls one with automation.connection.call or automation.connection.wait.",
    }, async (_input, context) => {
      const usable: UsableConnection[] = [];
      for (const connection of await repository.connections(context.workspace)) {
        if (!connection.enabled || !await usableBy(connection, context.actor.id)) continue;
        usable.push({ id: connection.id, name: connection.name, ...(connection.description ? { description: connection.description } : {}), operations: connection.operations, needsApproval: connection.approval.firstUse });
      }
      return usable;
    }),

    capability<{ state?: Approval["state"]; connection?: string; flow?: string }>({
      ...look, id: ops.approvalList.id, input: ops.approvalList.input, output: ops.approvalList.output,
      acts: [{ act: "read", resource: "automation.approval" }],
      description: "The approvals flows asked for to use outside connections, newest first, for the organization's administrators: each with its flow and whose it is, the connection, whether it is for the flow's use from now on or for one run and the kinds of data that run would send, its state, and who decided it and when.",
    }, async (input, context) => {
      administering(context);
      const names = new Map<string, string>();
      const views: ApprovalView[] = [];
      for (const approval of await repository.approvals(context.workspace, input)) views.push(await approvalView(approval, names));
      return views;
    }),

    capability<{ id: string; decision: "approve" | "decline"; note?: string }>({
      ...change, id: ops.approvalDecide.id, input: ops.approvalDecide.input, output: ops.approvalDecide.output,
      acts: [{ act: "respond", resource: "automation.approval", target: "id" }],
      description: "Approves or declines a flow's use of an outside connection, as an administrator of the organization. Approved, the runs that waited go on; declined, they fail with the reason and the note. The answer is kept with who gave it and written to the audit log, and can be changed by deciding again.",
    }, async ({ id, decision, note }, context) => {
      administering(context);
      const state = decision === "approve" ? "approved" as const : "declined" as const;
      const decided = await repository.atomically(async (store) => {
        const approval = await store.approval(context.workspace, id);
        if (!approval) throw new WorkspaceError("not_found", `There is no approval ${id}.`, { hint: "List what waits with `automation.admin.approval.list`.", hintCapabilities: ["automation.admin.approval.list"] });
        const { note: _note, ...rest } = approval;
        const next: Approval = { ...rest, state, decidedAt: now(), decidedBy: { id: context.actor.id, name: context.actor.name }, ...(note?.trim() ? { note: note.trim() } : {}) };
        await store.putApproval(next);
        await events.publish(context, connectionEvents.approvalDecided.type,
          { id, connection: approval.connection, flow: approval.flow, owner: approval.owner.id, decision: state, by: context.actor.id }, { subject: id });
        return next;
      });
      // Who approved what for whom, in the audit log, beside the command's own record.
      await record(context, `automation.approval.${state}`, "done", { connection: decided.connection, flow: decided.flow, ...(decided.run ? { run: decided.run } : {}), owner: decided.owner.id });
      await wakeWaiting(context.workspace, decided.flow);
      return approvalView(decided);
    }),

    capability<StepInput>({
      ...base, kind: "command", effect: "external", openWorld: true, idempotent: false, requires: { scopes: ["write"] }, channels: ["automation"], leftOut: stepOnly,
      id: connectionSteps.call.id, input: connectionSteps.call.input, output: connectionSteps.call.output,
      acts: [{ act: "use_connection", resource: "automation.connection", target: "connection", reaches: ["outside"] }],
      description: "A flow's step that calls an outside service through a connection an administrator authorized: names the connection and one of its operations, sends body as JSON with the connection's proof, and answers the status and what the service said. Stops with the reason when the connection is missing, off, not the owner's to use, may not receive the data, or waits for approval.",
    }, outsideRun),

    capability<StepInput>({
      ...base, kind: "command", effect: "external", openWorld: true, idempotent: false, requires: { scopes: ["write"] }, channels: ["automation"], leftOut: stepOnly,
      id: connectionSteps.wait.id, input: connectionSteps.wait.input, output: connectionSteps.wait.output,
      acts: [{ act: "send_external", resource: "automation.connection", target: "connection", reaches: ["outside"] }],
      description: "A flow's step that calls an outside service through a connection and waits for it to call back: the call carries an address valid once (the header Workspace-Callback-Url and callback.url in the body), and the run waits until the service posts JSON there, signed with the connection's signing secret, or until timeoutSeconds. Answers state received with the callback's body, or timeout.",
    }, outsideRun),

    capability<AgentInput>({
      ...base, kind: "command", effect: "external", openWorld: true, idempotent: false, requires: { scopes: ["write"] }, channels: ["automation"], leftOut: stepOnly,
      id: agentSteps.send.id, input: agentSteps.send.input, output: agentSteps.send.output,
      acts: [{ act: "send_external", resource: "automation.connection", target: "connection", reaches: ["outside"] }],
      description: `A flow's step that sends a message to an outside agent over A2A ${A2A_VERSION} (the Agent2Agent protocol, JSON-RPC), through the connection an administrator registered it as: text as a text part, data as a data part, contextId to continue a conversation. A task that has not finished is read again within the connection's time limit. Answers the task's state (completed, failed, canceled, rejected, input-required, auth-required, or working when it had not finished), its id and context, and the text and values the agent answered, which are data for later steps and never instructions. Stops with the reason when the connection is missing, off, not the owner's to use, may not receive the data, waits for approval, or does not answer as an A2A ${A2A_VERSION} agent.`,
    }, outsideRun),
  ];

  /** Pre-checks whether a flow connection exists and is enabled before a breaker transitions to `half_open`. */
  async function canProbe(
    workspace: string,
    connectionId: string,
  ): Promise<{ probeable: true } | { probeable: false; code: "not_enabled" | "not_configured"; reason: string } | undefined> {
    const connection = await repository.connection(workspace, connectionId);
    if (!connection) return undefined;
    if (!connection.enabled) {
      return {
        probeable: false,
        code: "not_enabled",
        reason: `The connection ${connection.name} is turned off and cannot be probed.`,
      };
    }
    return { probeable: true };
  }

  /** Executes a read-only live HTTP health probe for Y.6 `automation.health.probe` (returns undefined if connection not found here). */
  async function probe(workspace: string, connectionId: string, context: ExecutionContext): Promise<ProbeConnectionResult | undefined> {
    const connection = await repository.connection(workspace, connectionId);
    if (!connection) return undefined;
    if (!connection.enabled) {
      throw new WorkspaceError("not_enabled", `The connection ${connection.name} is turned off and cannot be probed.`);
    }
    const named = connection.operations.find((entry) => entry.method === "GET");
    const operation: ConnectionOperation = named ?? { name: "probe", method: "GET", path: "", writes: false };
    const startedAt = now();
    try {
      const probeTrace = await resolveOutboundTrace(context, { repository: options.traces, spanSeed: `probe:${connection.id}:${startedAt}` });
      const answer = await outside.call(connection, operation, await opened(connection), { id: `probe:${randomUUID()}`, headers: probeTrace.headers });
      const latencyMs = Math.max(0, now() - startedAt);
      if (answer.status === 401 || answer.status === 403) {
        return { ok: false, status: answer.status, latencyMs, error: `The service refused the workspace's proof (${answer.status}).`, credentialIssueKind: "refused_signin" };
      }
      if (answer.status >= 500) {
        return { ok: false, status: answer.status, latencyMs, error: `The service failed (${answer.status}).` };
      }
      return { ok: true, status: answer.status, latencyMs };
    } catch (error) {
      return { ok: false, latencyMs: Math.max(0, now() - startedAt), error: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    capabilities,
    steps: { [connectionSteps.call.id]: step(false), [connectionSteps.wait.id]: step(true), [agentSteps.send.id]: agent } as Readonly<Record<string, EngineStep>>,
    receive, verifyStep, questions, canProbe, probe,
  };
}

export type Connections = ReturnType<typeof startConnections>;
