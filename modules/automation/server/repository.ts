import type { FlowDocument, FlowRunError, FlowRunState, FlowRunStep, FlowSchedule } from "@open-workspace/automation-contracts";
import type {
  ApprovalState, ConnectionApproval, ConnectionData, ConnectionHealth, ConnectionLimits, ConnectionOperation, ConnectionProof, ConnectionUsers,
} from "@open-workspace/automation-contracts/connections";
import type { FlowStepWait } from "@open-workspace/automation-contracts";
import type {
  AgentCard, CardReview, ConnectionUses, ConnectorAudience, ConnectorConnectionState, ConnectorData, ConnectorHealth, ConnectorKind, ConnectorOperation, ConnectorSignIn, OrganizationUsers,
} from "@open-workspace/automation-contracts/connectors";
import type {
  CodeConnectorConfig, CrmConnectorConfig, OutboundWorkspaceContentMode, OutsideConnectionCategory,
} from "@open-workspace/core/outside-connections";
import {
  DEFAULT_RUN_DETAILS_RETENTION_DAYS, RUN_DETAILS_RETENTION_DAYS,
  type AllowedRunWindow, type CallerBindingTarget, type DataConnectionAccessMode, type DataConnectionConfig, type DataConnectionKind, type DataConnectionLayer,
  type DataNodeAccessMode, type DataNodeGrantSubjectKind, type DataNodeKind, type DataNodeParameterField, type DataNodeSpec, type DataSyncColumnSchema,
  type FileSyncFreshnessStatus, type SchemaDriftDiff,
} from "@open-workspace/automation-contracts/data-sync";
import type {
  IncomingWebhookHmacMode, IncomingWebhookRunAsKind, ProviderHmacConfig,
} from "@open-workspace/automation-contracts/incoming-webhooks";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { FlowStepAwait } from "@open-workspace/automation-contracts/durable";
import type { FlowAgentStarter, FlowJudgmentView } from "@open-workspace/automation-contracts/judgment";
import type { TableTarget } from "@open-workspace/automation-contracts/tables";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { AnswerKept, MentionTask } from "@open-workspace/core/mention-task";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "@open-workspace/server-core/module";

/*
 * Where flows and their runs are kept. A flow is the organization's, made by a person who it runs as; its
 * definition will move into a file of Drive with F1, and the runs stay here.
 */

/** What sets a flow off: an event of one type, optionally only when fields of its data have given values. */
export interface Starter {
  event: string;
  where?: Record<string, string | number | boolean | null>;
}

/** What a flow does: one capability of the registry, with its input, where `{{event.…}}` stands for a part of the event. */
export interface Step {
  capability: string;
  input: Record<string, unknown>;
}

export interface Flow {
  id: string;
  workspace: string;
  name: string;
  /** Who it runs as: whoever turned it on, with the permission they have when it runs (AG-08). */
  owner: { id: string; name: string };
  starter: Starter;
  steps: Step[];
  enabled: boolean;
  createdAt: number;
}

/** One time a flow was set off. `suppressed` says why it did not run; otherwise the task says how it went. */
export interface FlowRun {
  id: string;
  flow: string;
  workspace: string;
  event: string;
  correlationId: string;
  task?: string;
  suppressed?: "loop" | "limit";
  at: number;
}

/*
 * Flows kept as files (F1, decision 0034). The definition is the content of a Drive file of kind `flow`: Drive keeps
 * its name, its place, its sharing and its saved revisions. What automation keeps beside it is what runs: the
 * revision that is on and whom it runs as, each revision it was shown (so that the one that is on stays as it was
 * when the draft moves on), the runs and each step of each run.
 */

/** A flow kept as a file: its record beside the file, whose id it shares. */
export interface DocumentFlow {
  id: string;
  workspace: string;
  name: string;
  owner: { id: string; name: string };
  createdAt: number;
  enabled: boolean;
  activeRevision?: number;
  /**
   * Whom its runs run as: whoever turned the active revision on (AG-08), or for an organization's flow the service
   * account an administrator chose (F3), marked by `kind`.
   */
  enabledBy?: RunActor;
  /** The enabling event’s private outbox sequence. Only later committed events qualify. */
  personalActivation?: string;
  /** An organization's flow: the administrator who had it run as a service account, and when (F3). */
  service?: { by: { id: string; name: string }; at: number; taskOwner?: string; taskOwnerVersion?: number; reviewActivation?: string };
  /** The event type the active revision starts on, so that an event finds its flows at once. */
  starterEvent?: string;
  paused?: { reason: string; at: number; by?: string };
  failing?: { since: number; runs: number; error?: FlowRunError };
  /** For a flow on a schedule: what it runs by, fixed when its active revision was turned on, and its next planned occurrence (GLB-032). */
  schedule?: ArmedSchedule;
}

/**
 * A schedule as it is kept. `armedAt` is when it was turned on: it tells this arming's tasks from an earlier one's,
 * so that a flow turned off and on again plans afresh. `task` is the task that waits for the next occurrence.
 */
export interface ArmedSchedule extends FlowSchedule {
  armedAt: number;
  task?: string;
}

/** One saved revision of a flow's definition, as automation was shown it. */
export interface FlowRevisionRecord {
  flow: string;
  workspace: string;
  revision: number;
  definition: FlowDocument;
  savedAt: number;
  by?: { id: string; name: string };
  /** It passed the checks when it was turned on. */
  verified: boolean;
}

/** Whom a run runs as: a person, or a service account of the organization for an organization's flow (F3). */
export interface RunActor { id: string; name: string; kind?: "person" | "agent" | "service" | "system" }

/** One run of a flow kept as a file. Its state is its own: a run waits, fails and is resumed apart from its tasks. */
export interface DocumentRun {
  /** The employee who proposed a particular report delivery under the organization's configured rule. */
  reportProposer?: string;
  /** The organization task activation under which this service run was admitted. */
  reviewActivation?: string;
  /** Personal opt-in under which this occurrence was admitted. */
  personalActivation?: string;
  id: string;
  flow: string;
  workspace: string;
  revision: number;
  mode: "live" | "test";
  state: FlowRunState;
  at: number;
  endedAt?: number;
  /** The event that started it, for a run an event started. */
  event?: string;
  correlationId: string;
  /** The task running it now. */
  task?: string;
  actor: RunActor;
  reason?: string;
  error?: FlowRunError;
  /** What it was started with: the events, or the values a person gave. */
  input?: unknown;
  /** The steps of a test run the person confirmed may act for real, by pointer. */
  confirmed?: string[];
}

/** One step of a run. `key` is its pointer, and for a step in loops the index of each loop around it. */
export interface StepRecord {
  run: string;
  key: string;
  /** Its place among the run's steps, in the order they were reached. */
  position: number;
  pointer: string;
  name: string;
  iteration: number[];
  state: FlowRunStep["state"];
  attempt: number;
  startedAt?: number;
  durationMs?: number;
  input?: unknown;
  output?: unknown;
  error?: FlowRunError;
  preview?: true;
  confirm?: true;
  path?: string;
  /** What a step that calls through an outside connection waits for, while it waits (X6). */
  wait?: FlowStepWait;
  /** What a step of a durable run waits for, while it waits: a time, an event, a decision (F3). */
  awaiting?: FlowStepAwait;
  /** For a `try`: the failure its `catch` took, and the step that failed, so that a run read again takes the same path (F3). */
  caught?: { key: string; error: FlowRunError };
}

/**
 * What one step of a run waits for (F3; EVT-04), kept so that a server that stops loses no wait: a time, one event,
 * or a person's decision. One per step of a run; it ends once, as received (the event came, the decision was given,
 * the time came) or expired (a listen or a decision gave up), or cancelled with its run.
 */
export interface RunWait {
  id: string;
  workspace: string;
  run: string;
  flow: string;
  /** The step's key in its run. */
  step: string;
  /** `request`: a step a rule asks first about waits for its request (AP3), whose id is `eventType`. */
  kind: "time" | "event" | "decision" | "request";
  state: "pending" | "received" | "expired" | "cancelled";
  createdAt: number;
  /** When it ends by itself. */
  until: number;
  /** For `event`: the type it waits for, and the rest of the filter. */
  eventType?: string;
  filter?: Record<string, unknown>;
  /** Digest of the exact reviewed publication, its service identity and its recipients. */
  announcement?: string;
  /** For `decision`: who may answer, what they are asked, and whom the run runs as. */
  approvers?: { id: string; name?: string }[];
  requirePerson?: boolean;
  message?: string;
  actor?: RunActor;
  /** What ended it: the event, or the answer. */
  body?: unknown;
  settledAt?: number;
  /** Who ended it; `agent` when a person's Workspace Agent answered a decision for them (WA4). */
  settledBy?: { id: string; name: string; agent?: { id: string; name: string } };
}

/*
 * Outside connections for flows (X6; AGF-013 to AGF-015). A connection is an organization's: where an outside
 * service is, how the workspace proves itself to it, and what flows may do through it. Its secrets are not here: they
 * are sealed among the workspace's secrets, and a connection keeps only their references. Beside it, the approvals
 * administrators gave or declined, and the addresses steps wait at for a service to call back.
 */

/** An outside service an organization's flows may call. */
export interface Connection {
  id: string;
  workspace: string;
  name: string;
  description?: string;
  /** The service's address; an operation is a path under it. */
  address: string;
  proof: ConnectionProof;
  /** The reference of the key or client secret the proof needs, sealed; never the secret. */
  secretRef?: string;
  /** The reference of the signing secret: it signs the requests of a signed connection, and the service's callbacks. */
  signingRef: string;
  /** After a rotation, the secret before it, which callbacks may still be signed with until `previousSigningUntil`. */
  previousSigningRef?: string;
  previousSigningUntil?: number;
  operations: ConnectionOperation[];
  users: ConnectionUsers;
  data: ConnectionData;
  approval: ConnectionApproval;
  signedCallbacks: boolean;
  limits: ConnectionLimits;
  enabled: boolean;
  health?: ConnectionHealth;
  /** Raised by each change, which names the version it was read at. */
  version: number;
  createdAt: number;
  changedAt: number;
  changedBy: string;
}

/*
 * Connectors and their connections (X8; AGF-021 to AGF-029). A connector is an MCP server the organization reaches,
 * with the tools it read from it as operations; a link is one way through it: a person's own sign-in, or the
 * organization's integration account. Tokens, keys and client secrets are sealed among the workspace's secrets and
 * kept here only by their references.
 */

/** An MCP server the organization's people, flows and agents may reach. */
export interface Connector {
  kind: ConnectorKind;
  category?: OutsideConnectionCategory;
  presetId?: string;
  outboundWorkspaceContent?: OutboundWorkspaceContentMode;
  monthlyCallLimit?: number;
  crm?: CrmConnectorConfig;
  code?: CodeConnectorConfig;
  codeFiles?: { path: string; content: string; size: number }[];
  timeoutMs?: number;
  card?: AgentCard;
  review?: CardReview;
  id: string;
  workspace: string;
  name: string;
  description?: string;
  address: string;
  signIn: ConnectorSignIn;
  /** The reference of the OAuth client's secret, sealed. */
  clientSecretRef?: string;
  audience: ConnectorAudience;
  operations: ConnectorOperation[];
  data: ConnectorData;
  enabled: boolean;
  /** A person's own server: it serves that person alone (AGF-025). */
  addedBy?: { id: string; name: string };
  /** A private server that requires sign-in before it discloses its first tool list. Consumed once. */
  firstTools?: "reads" | string[];
  health?: ConnectorHealth;
  version: number;
  createdAt: number;
  changedAt: number;
  changedBy: string;
}

/** Aggregated monthly call count per (connection, department, month) — zero per-user tracking (V.6, S.1). */
export interface ConnectionUsageRow {
  workspace: string;
  connectionId: string;
  departmentId: string;
  month: string;
  callCount: number;
  updatedAt: number;
}

/** A sign-in started and not yet finished: found by its state's hash, valid until `until`. */
export interface PendingSignIn {
  stateHash: string;
  authority?: string;
  exchanging?: true;
  /** The reference of the PKCE verifier, sealed. */
  verifierRef: string;
  redirectUrl: string;
  until: number;
  /** Who started it: the person, or the administrator signing in the organization's integration account. */
  by: string;
  returnTo?: string;
}

/** One way through a connector: a person's own, or the organization's. */
export interface ConnectorLink {
  id: string;
  workspace: string;
  connector: string;
  kind: "personal" | "organization";
  /** For a person's own: whose. One per person and connector. */
  person?: { id: string; name: string };
  /** For the organization's: its name and who may use it. */
  name?: string;
  users?: OrganizationUsers;
  state: ConnectorConnectionState;
  reason?: string;
  serviceApproval?: boolean;
  account?: string;
  /** The reference of what signs in, sealed: the tokens as JSON, or the key. */
  secretRef?: string;
  /** True for links migrated from BP29 `copilot_connectors` whose sealed secret is a raw key string rather than JSON `{ key }`. */
  rawSecret?: boolean;
  pending?: PendingSignIn;
  connectedAt?: number;
  usedAt?: number;
  uses: ConnectionUses;
  version: number;
  changedAt: number;
}

/** A flow's request to use a connection, and what an administrator answered. */
export interface Approval {
  id: string;
  workspace: string;
  connection: string;
  flow: string;
  /** `flow` for the flow's use from now on, or `run:<run>:<step>` for one step of one run. One approval per scope. */
  scope: string;
  run?: string;
  /** The kinds of data the run would send, for an approval of one run. */
  kinds?: string[];
  /** Whose flow it is: whom the run that asked runs as. */
  owner: { id: string; name: string };
  state: ApprovalState;
  requestedAt: number;
  decidedAt?: number;
  decidedBy?: { id: string; name: string };
  note?: string;
}

/** The address a step waits at for the service to call back, once, before it expires (AGF-014). */
export interface CallbackWait {
  id: string;
  workspace: string;
  run: string;
  flow: string;
  /** The step's key in its run. */
  step: string;
  connection: string;
  /** The SHA-256 of the address's token: the token itself is given to the service and kept nowhere. */
  tokenHash: string;
  state: "pending" | "received" | "expired" | "cancelled";
  createdAt: number;
  expiresAt: number;
  settledAt?: number;
  /** The HTTP status the service answered the step's call with. */
  status: number;
  /** The JSON Schema the callback's body must match. */
  schema?: Record<string, unknown>;
  /** The callback's body, once received: the step's output. */
  body?: unknown;
}

/*
 * A flow that starts on a table (F4): what it has seen of the table, so that each record added after it was turned on
 * starts one run. A sheet gives its records no ids, so a record is new by its place among the table's records that
 * hold something: those after the ones seen. `added` only grows, and names each run's event, so that two reads at
 * once start one run per record.
 */
export interface TableWatch {
  workspace: string;
  flow: string;
  /** The revision that was turned on with it. */
  revision: number;
  /** The spreadsheet, the worksheet and the table or named range. */
  file: string;
  target: TableTarget;
  /** How many records the table held when it was last read. */
  seen: number;
  /** How many records were taken as added since it was turned on. */
  added: number;
  armedAt: number;
  checkedAt: number;
  /** Raised by each change, which names the version it read. */
  version: number;
}

/**
 * A flow that starts on its owner's agent's judgment (WA4): what it watches and what it has seen and decided. Kept
 * while the flow is off too, so that its judgments can still be read; `armed` says whether watched events count.
 * The changes since the agent last looked wait in `pending`, and a run planned for a time the agent chose in `planned`.
 */
export interface AgentWatch {
  workspace: string;
  flow: string;
  /** The revision that was turned on with it. */
  revision: number;
  armed: boolean;
  starter: FlowAgentStarter;
  /** The filters of the events it watches, as an event starter's. */
  filters: Record<string, unknown>[];
  armedAt: number;
  /** What changed since the agent last looked, oldest first. */
  pending: EventEnvelope[];
  askedAt?: number;
  planned?: { judgment: string; at: number; input: unknown[] };
  /** Newest first. */
  judgments: FlowJudgmentView[];
  /** Raised by each change, which names the version it read. */
  version: number;
}

export interface RunFilter { flow?: string; state?: FlowRunState; after?: number; before?: number; actor?: string; limit: number }

/** The mention and the progress needed to resume its conversation with the agent after a worker restarts. */
export type StoredMentionTask = MentionTask & {
  sequence: number;
  createdAt: number;
  grantExpiresAt: number;
  grantUrl?: string;
  grant?: string;
  /** Keep an in-flight A2A conversation bound to the admitted address it started at. */
  endpoint?: string;
  remoteId?: string;
  /** The remote id was checked for exclusive ownership under the Automation store's lock. */
  remoteBound?: true;
  /** A local cancellation was committed and the remote task still needs CancelTask. */
  cancelPending?: boolean;
  remoteContext?: string;
  dispatchStartedAt?: number;
  /** When the task began to wait for its author's answer: its time limit stands still from then until the answer (CHAT-102). */
  pausedAt?: number;
  deadline?: number;
  question?: string;
  /** Copilot's pending approval for an outside write. */
  askId?: string;
  answer?: string;
  /** Whom the app may reply to, from the author's reply item; absent when the item names no audience. */
  replyAudience?: "organization" | string[];
  /** Why the answer stays in the task's page (CHAT-103). */
  kept?: AnswerKept;
  /** The inputs that contributed to the answer, sealed before it can be posted. */
  reads?: { resources: ResourceRef[]; incomplete?: true };
  /** Operations admitted on the mentioned MCP connector when the person asked. */
  operations?: string[];
  reason?: string;
  /** An admission refusal the requester may see after losing a file they read. */
  refused?: true;
  /** The author's answer to a question, until it is sent. */
  reply?: string;
  /** Retries of one continuation send the same A2A message, even if its deadline changes. */
  replyMessageId?: string;
};

export interface AutomationRepository {
  /** Candidate types only. The ordinary lookup still checks the flow, filters and current access. */
  eventInterests?(workspace: string, types: readonly string[]): Promise<{
    flows: Set<string>; documents: Set<string>; waits: Set<string>; watches: boolean;
  }>;
  /** Only the selected flow revision can participate in the originating rule's commit. */
  withTransactionReads?<T>(read: () => Promise<T>): Promise<T>;
  /** At most one task per source message and connector in an organization, including concurrent deliveries. */
  addMentionTask(task: StoredMentionTask): Promise<boolean>;
  mentionTask(workspace: string, id: string): Promise<StoredMentionTask | undefined>;
  mentionTaskFor(workspace: string, message: string, connector: string): Promise<StoredMentionTask | undefined>;
  /** Check for a different owner in the same transaction that binds a remote task. */
  otherMentionOwnsRemote(workspace: string, connector: string, remote: string, local: string): Promise<boolean>;
  /** Move from the expected sequence to the next. A stale worker cannot overwrite a newer state. */
  updateMentionTask(task: StoredMentionTask, expectedSequence: number): Promise<boolean>;
  documentFlows(workspace: string): Promise<DocumentFlow[]>;
  /** Hold the current enabled revision through the transaction that admits its event. */
  documentFlow(workspace: string, id: string, lock?: "share" | "update"): Promise<DocumentFlow | undefined>;
  /** The enabled flows kept as files that an event of this type starts. */
  startingDocuments(workspace: string, event: string): Promise<DocumentFlow[]>;
  /** The enabled flows on a schedule, of every organization: what the server looks over when it starts. */
  scheduledDocuments(): Promise<DocumentFlow[]>;
  putDocumentFlow(flow: DocumentFlow): Promise<void>;
  removeDocumentFlow(workspace: string, id: string): Promise<void>;
  putRevision(revision: FlowRevisionRecord): Promise<void>;
  revision(workspace: string, flow: string, revision: number): Promise<FlowRevisionRecord | undefined>;
  /** A flow's revisions, newest first. */
  revisions(workspace: string, flow: string): Promise<FlowRevisionRecord[]>;
  /** Adds a run, unless the flow has one for its event already: answers whether it was added. */
  addDocumentRun(run: DocumentRun): Promise<boolean>;
  putDocumentRun(run: DocumentRun): Promise<void>;
  documentRun(workspace: string, id: string): Promise<DocumentRun | undefined>;
  /** Runs newest first, of the flows given or all. */
  documentRuns(workspace: string, filter: RunFilter & { flows?: string[] }): Promise<DocumentRun[]>;
  /** Whether a flow kept as a file ran already in this chain of work, for another event. */
  documentRanInChain(flow: string, correlationId: string, event: string): Promise<boolean>;
  /** How many live runs a flow kept as a file started since a time, suppressed ones apart. */
  documentRunsSince(flow: string, since: number): Promise<number>;
  putStep(step: StepRecord): Promise<void>;
  /** Consecutive pure assignments with distinct step keys, in execution order. */
  putSteps(steps: readonly StepRecord[]): Promise<void>;
  /** A run's steps, in the order they were reached. */
  steps(run: string): Promise<StepRecord[]>;

  /** An organization's connections, by name. */
  connections(workspace: string): Promise<Connection[]>;
  connection(workspace: string, id: string): Promise<Connection | undefined>;
  putConnection(connection: Connection): Promise<void>;
  /** Removes a connection with the approvals given for it. */
  removeConnection(workspace: string, id: string): Promise<void>;
  /** An organization's connectors, by name (X8). */
  connectors(workspace: string): Promise<Connector[]>;
  connector(workspace: string, id: string): Promise<Connector | undefined>;
  /** Keeps a connector. With `expectedVersion`, only over the version it was read at, answering whether this call kept it. */
  putConnector(connector: Connector, expectedVersion?: number): Promise<boolean>;
  /** Removes a connector with its connections. */
  removeConnector(workspace: string, id: string): Promise<void>;
  /** An organization's connections to connectors, of one connector or one person, by when they changed. */
  connectorLinks(workspace: string, filter?: { connector?: string; person?: string }): Promise<ConnectorLink[]>;
  connectorLink(workspace: string, id: string): Promise<ConnectorLink | undefined>;
  /** The connection whose sign-in was started with this state, by the state's hash. */
  connectorLinkBySignIn(stateHash: string): Promise<ConnectorLink | undefined>;
  /**
   * Keeps a connection. With `expectedVersion`, only over the version it was read at; without, only where its
   * connector has no connection of the same person yet. Answers whether this call kept it.
   */
  putConnectorLink(link: ConnectorLink, expectedVersion?: number): Promise<boolean>;
  removeConnectorLink(workspace: string, id: string): Promise<void>;
  /** Records one call against an outside connection for (department, YYYY-MM) and returns the new monthly total across departments (V.6). */
  recordConnectionUsage(workspace: string, connectionId: string, departmentId: string, month: string, at: number): Promise<number>;
  /**
   * Atomically checks whether the connection's monthly call total is strictly below `limit` (when positive) and,
   * if allowed, increments `(workspace, connectionId, departmentId, month)` in one transaction (V.6).
   */
  claimConnectionUsage(
    workspace: string,
    connectionId: string,
    departmentId: string,
    month: string,
    limit: number | undefined,
    at: number,
  ): Promise<{ allowed: boolean; used: number }>;
  /** Total calls recorded for one outside connection in a given YYYY-MM month across all departments (V.6). */
  connectionMonthlyCalls(workspace: string, connectionId: string, month: string): Promise<number>;
  /** Aggregated usage rows for one month, optionally filtered to one connection (V.6, S.1). */
  connectionUsage(workspace: string, filter: { month: string; connectionId?: string }): Promise<ConnectionUsageRow[]>;
  /** An organization's approvals, newest first. */
  approvals(workspace: string, filter?: { state?: ApprovalState; connection?: string; flow?: string }): Promise<Approval[]>;
  approval(workspace: string, id: string): Promise<Approval | undefined>;
  /** The approval of a flow's use of a connection in one scope, if it was ever asked for. */
  approvalFor(workspace: string, connection: string, flow: string, scope: string): Promise<Approval | undefined>;
  /** Adds an approval, unless its connection, flow and scope have one already: answers whether it was added. */
  addApproval(approval: Approval): Promise<boolean>;
  putApproval(approval: Approval): Promise<void>;
  /** The wait behind an address's token, by the token's hash. */
  callbackByToken(tokenHash: string): Promise<CallbackWait | undefined>;
  /** The wait of one step of a run. */
  callbackOf(run: string, step: string): Promise<CallbackWait | undefined>;
  putCallback(wait: CallbackWait): Promise<void>;
  /**
   * Ends a wait that is still pending, as received with its body, expired or cancelled: answers whether this call
   * ended it. Two callbacks at once, or a callback and the time running out, end it once.
   */
  settleCallback(id: string, state: "received" | "expired" | "cancelled", at: number, body?: unknown): Promise<boolean>;

  /** Adds a step's wait, unless the step has one already: answers whether it was added. */
  addWait(wait: RunWait): Promise<boolean>;
  /** The wait of one step of a run. */
  waitOf(run: string, step: string): Promise<RunWait | undefined>;
  wait(workspace: string, id: string): Promise<RunWait | undefined>;
  /** Reviewer pages include run state and flow name. Announcements still need a live task-owner check. */
  waits(workspace: string, filter: { reviewer?: string; kind?: RunWait["kind"]; state?: RunWait["state"]; eventType?: string; run?: string; flow?: string; before?: { at: number; id: string }; limit: number }): Promise<(RunWait & { inbox?: { waiting: boolean; name?: string } })[]>;
  /** Ends a wait that is still pending: answers whether this call ended it. Two answers at once end it once. */
  settleWait(id: string, state: "received" | "expired" | "cancelled", at: number, body?: unknown, by?: { id: string; name: string; agent?: { id: string; name: string } }): Promise<boolean>;
  cancelRequestWaits(workspace: string, run: string, at: number): Promise<void>;

  /** What a flow that starts on a table has seen of it (F4). */
  tableWatch(workspace: string, flow: string): Promise<TableWatch | undefined>;
  /** The flows that watch a spreadsheet, by its file id. */
  tableWatches(workspace: string, file: string): Promise<TableWatch[]>;
  /** Keeps a watch as given, over the flow's one before. */
  putTableWatch(watch: TableWatch): Promise<void>;
  /**
   * Moves a watch on from the version it was read at: answers whether this call moved it. Two reads of the same
   * change at once move it once.
   */
  advanceTableWatch(workspace: string, flow: string, version: number, change: { seen: number; added: number; checkedAt: number }): Promise<boolean>;
  removeTableWatch(workspace: string, flow: string): Promise<void>;

  /** A flow that starts on its agent's judgment (WA4). */
  agentWatch(workspace: string, flow: string): Promise<AgentWatch | undefined>;
  /** The armed watches of an organization, by flow. */
  agentWatches(workspace: string): Promise<AgentWatch[]>;
  /**
   * Keeps a watch. With `expectedVersion`, only over the version it was read at, answering whether this call kept it,
   * so that two changes at once keep one; without, over whatever was there.
   */
  putAgentWatch(watch: AgentWatch, expectedVersion?: number): Promise<boolean>;
  removeAgentWatch(workspace: string, flow: string): Promise<void>;

  /** Install a W7 row as a Drive file and initial document revision in the same transaction as its creation. */
  adoptFlow(workspace: string, id: string): Promise<void>;
  trashFlowFile(workspace: string, id: string, at: number): Promise<void>;
  isFileBacked(workspace: string, id: string): Promise<boolean>;
  flows(workspace: string): Promise<Flow[]>;
  flow(workspace: string, id: string): Promise<Flow | undefined>;
  /** The enabled flows of an organization that an event of this type sets off. */
  starting(workspace: string, event: string): Promise<Flow[]>;
  putFlow(flow: Flow): Promise<void>;
  removeFlow(workspace: string, id: string): Promise<void>;
  /** Adds a run, unless the flow has one for the event already: answers whether it was added. */
  addRun(run: FlowRun): Promise<boolean>;
  /** Whether the flow ran already in this chain of work, for another event. */
  ranInChain(flow: string, correlationId: string, event: string): Promise<boolean>;
  /** How many runs the flow started since a time. */
  runsSince(flow: string, since: number): Promise<number>;
  /** An organization's runs, newest first, of one flow or all. */
  runs(workspace: string, filter: { flow?: string; limit: number }): Promise<FlowRun[]>;

  // BP52 Data Sync in Flows (migration 585)
  dataConnections(workspace: string, filter?: { layer?: DataConnectionLayer; ownerUserId?: string; departmentId?: string }): Promise<StoredDataConnection[]>;
  dataConnection(workspace: string, id: string): Promise<StoredDataConnection | undefined>;
  putDataConnection(connection: StoredDataConnection, expectedVersion?: number): Promise<boolean>;
  recordDataConnectionUsage(workspace: string, id: string, at: number): Promise<void>;
  removeDataConnection(workspace: string, id: string): Promise<boolean>;

  dataNodes(workspace: string, filter?: { connectionId?: string; layer?: "organization" | "department"; departmentId?: string }): Promise<StoredDataNode[]>;
  dataNode(workspace: string, id: string): Promise<StoredDataNode | undefined>;
  putDataNode(node: StoredDataNode): Promise<void>;
  removeDataNode(workspace: string, id: string): Promise<boolean>;

  dataNodeVersions(workspace: string, nodeId: string): Promise<StoredDataNodeVersion[]>;
  dataNodeVersion(workspace: string, nodeId: string, version: number): Promise<StoredDataNodeVersion | undefined>;
  putDataNodeVersion(record: StoredDataNodeVersion): Promise<void>;

  dataNodeGrants(workspace: string, filter?: { nodeId?: string; subjectKind?: DataNodeGrantSubjectKind; subjectId?: string }): Promise<StoredDataNodeGrant[]>;
  dataNodeGrant(workspace: string, id: string): Promise<StoredDataNodeGrant | undefined>;
  putDataNodeGrant(grant: StoredDataNodeGrant): Promise<void>;
  /** Atomically revokes `grantId` and every downstream grant descended via `parentGrantId`, returning all revoked grant ids. */
  revokeDataNodeGrantCascade(workspace: string, grantId: string): Promise<string[]>;

  dataSyncSchemas(workspace: string, flowId: string): Promise<StoredDataSyncSchema[]>;
  dataSyncSchema(workspace: string, flowId: string, stepKey: string): Promise<StoredDataSyncSchema | undefined>;
  putDataSyncSchema(record: StoredDataSyncSchema): Promise<void>;

  fileSyncFreshness(workspace: string, fileId: string): Promise<StoredFileSyncFreshness | undefined>;
  putFileSyncFreshness(record: StoredFileSyncFreshness): Promise<void>;

  /** Prunes stored step inputs/outputs for finished runs older than `cutoffAt` (BP52 retention safeguard). */
  pruneExpiredRunDetails(workspace: string, cutoffAt: number): Promise<number>;
  /** Lists workspace ids that currently have stored document runs, for the periodic retention sweep. */
  workspacesWithDocumentRuns(): Promise<string[]>;

  // BP52 Step C Incoming-Webhook Flow Starter (migration 615)
  incomingWebhooks(workspace: string, filter?: { flowId?: string }): Promise<StoredIncomingWebhook[]>;
  incomingWebhook(workspace: string, id: string): Promise<StoredIncomingWebhook | undefined>;
  /** Looks up an incoming webhook across workspaces by its unique token SHA-256 hash. */
  incomingWebhookByTokenHash(tokenHash: string): Promise<StoredIncomingWebhook | undefined>;
  putIncomingWebhook(webhook: StoredIncomingWebhook): Promise<void>;
  recordIncomingWebhookTriggered(workspace: string, id: string, at: number): Promise<void>;
  removeIncomingWebhook(workspace: string, id: string): Promise<boolean>;
  removeIncomingWebhooksForFlow(workspace: string, flowId: string): Promise<StoredIncomingWebhook[]>;
  /** Atomically claims a replay id for a webhook; returns true if newly recorded, false if already seen (replay). */
  claimIncomingWebhookReplay(workspace: string, webhookId: string, replayId: string, receivedAt: number, expiresAt: number): Promise<boolean>;
  /** Prunes expired replay deduplication rows whose `expiresAt <= cutoffAt`. */
  pruneIncomingWebhookReplays(cutoffAt: number): Promise<number>;

  /** A run transition confined to one organization. Other changes still take the whole store. */
  atomically<T>(workspace: string, change: (store: AutomationRepository) => Promise<T>): Promise<T>;
  atomically<T>(change: (store: AutomationRepository) => Promise<T>): Promise<T>;
}

/** Stored three-layer data connection (BP52; migration 585). Credentials live sealed in SECRETS, never here. */
export interface StoredDataConnection {
  workspace: string;
  id: string;
  layer: DataConnectionLayer;
  departmentId?: string;
  ownerUserId?: string;
  name: string;
  description: string;
  kind: DataConnectionKind;
  address: string;
  config: DataConnectionConfig;
  secretRef?: string;
  accessMode: DataConnectionAccessMode;
  allowAdhocSql: boolean;
  maxConcurrentQueries: number;
  allowedRunWindow?: AllowedRunWindow;
  enabled: boolean;
  disabledReason?: string;
  disabledBy?: string;
  disabledAt?: number;
  lastUsedAt?: number;
  runCount: number;
  version: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

/** Stored published data node header (BP52; migration 585). */
export interface StoredDataNode {
  workspace: string;
  id: string;
  connectionId: string;
  layer: "organization" | "department";
  departmentId?: string;
  name: string;
  icon: string;
  description: string;
  kind: DataNodeKind;
  accessMode: DataNodeAccessMode;
  currentVersion: number;
  enabled: boolean;
  disabledReason?: string;
  adminContact?: string;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

/** Stored immutable version of a published data node (BP52; migration 585). */
export interface StoredDataNodeVersion {
  workspace: string;
  nodeId: string;
  version: number;
  spec: DataNodeSpec;
  parameterSchema: DataNodeParameterField[];
  callerBindings: Record<string, CallerBindingTarget>;
  allowedTables: string[];
  allowedColumns: string[];
  rowLimit: number;
  sensitivityLabelId?: string;
  sensitivityLabelValues?: Record<string, string | number | boolean>;
  createdAt: number;
  createdBy: string;
}

/** Stored hierarchical grant on a published data node (BP52; migration 585). */
export interface StoredDataNodeGrant {
  workspace: string;
  id: string;
  nodeId: string;
  parentGrantId?: string;
  subjectKind: DataNodeGrantSubjectKind;
  subjectId: string;
  includeDescendants: boolean;
  canRegrant: boolean;
  allowAdhocSql: boolean;
  grantedBy: string;
  grantedAt: number;
}

/** Stored schema snapshot and any pending schema-drift diff for a flow's data-sync step (BP52; migration 585). */
export interface StoredDataSyncSchema {
  workspace: string;
  flowId: string;
  stepKey: string;
  columns: DataSyncColumnSchema[];
  updatedAt: number;
  acknowledgedAt?: number;
  acknowledgedBy?: string;
  drift?: SchemaDriftDiff;
}

/** Stored freshness metadata for a synced spreadsheet or smart table (BP52; migration 585). */
export interface StoredFileSyncFreshness {
  workspace: string;
  fileId: string;
  flowId: string;
  flowName: string;
  nodeId?: string;
  nodeName?: string;
  syncedAt: number;
  rowCount: number;
  status: FileSyncFreshnessStatus;
  message?: string;
}

/** Stored incoming-webhook endpoint bound to a flow starter (BP52 Step C; migration 615). Secrets live sealed in SECRETS, never here. */
export interface StoredIncomingWebhook {
  workspace: string;
  id: string;
  flowId: string;
  /** Unguessable opaque public URL token (32 random bytes base64url). */
  token: string;
  /** SHA-256 hex digest of `token`, uniquely indexed for lookup. */
  tokenHash: string;
  /** Sealed secret reference (`secret:<uuid>`) in SECRETS. Never plaintext. */
  secretRef: string;
  /** Optional previous sealed secret reference if a grace window is ever used; cleared immediately on default rotate. */
  previousSecretRef?: string;
  previousSecretUntil?: number;
  hmacMode: IncomingWebhookHmacMode;
  hmacConfig: ProviderHmacConfig | Record<string, never>;
  payloadSchema: Record<string, unknown>;
  maxBodyBytes: number;
  rateLimitPerMinute: number;
  runAsKind: IncomingWebhookRunAsKind;
  runAsId: string;
  runAsName: string;
  enabled: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  rotatedAt?: number;
  lastTriggeredAt?: number;
}

export const AUTOMATION_REPOSITORY = token<AutomationRepository>("automation.repository", "where flows and their runs are kept");

export const remoteMentionConflict = "The outside agent returned a task already bound to another mention.";

/** Rows written before exclusive binding must establish ownership before exposing remote work. */
export async function hasRemoteConflict(store: AutomationRepository, task: StoredMentionTask) {
  return Boolean(task.remoteId && !task.remoteBound && await store.otherMentionOwnsRemote(task.workspace, task.connector, task.remoteId, task.id));
}

/**
 * Periodic worker sweep for BP52 Safeguard 2: enforces each organization's `automation.runDetailsRetentionDays`
 * (default 30 days) by pruning step inputs and sample outputs from finished runs past retention.
 */
export async function purgeExpiredRunDetails(store: AutomationRepository, settings: ConfigurationService, now: number): Promise<number> {
  const workspaces = await store.workspacesWithDocumentRuns?.();
  if (!workspaces?.length) return 0;
  let total = 0;
  for (const organization of workspaces) {
    const days = await settings.value<number>(RUN_DETAILS_RETENTION_DAYS, { organization }) ?? DEFAULT_RUN_DETAILS_RETENTION_DAYS;
    total += await store.pruneExpiredRunDetails(organization, now - days * 86_400_000);
  }
  return total;
}
