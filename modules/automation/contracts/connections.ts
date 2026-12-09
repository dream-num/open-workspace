import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import { agentSteps } from "./agents.ts";

/*
 * Outside connections for flows (X6; AGF-013 to AGF-015). An organization's administrator registers each outside
 * service its flows may call: where it is, how the workspace proves itself to it, the operations allowed, who may use
 * it, the kinds of data it may receive and whether a flow's use of it waits for an administrator's approval. A step
 * names a connection and one of its operations, never an address. What the page, programs and the server share of
 * that is here: the connection as it is shown, the approvals, and the ids and schemas of the capabilities and events.
 */

/** How the workspace proves itself to the service. The secret behind each is sealed and never shown again. */
export const proofKinds = ["key", "signed", "oauth"] as const;
export type ProofKind = (typeof proofKinds)[number];

export const operationMethods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** One thing a flow may ask of the service: a method and a path under the connection's address. */
export interface ConnectionOperation {
  /** What a step names: letters, digits, `-`, `_` and `.`. */
  name: string;
  method: (typeof operationMethods)[number];
  /** Under the connection's address, starting with `/`. */
  path: string;
  description?: string;
  /** Whether it changes something at the service. Anything but GET does unless the administrator says otherwise. */
  writes: boolean;
  /** Explicit permission to offer this read-only GET for selected private secretary questions. */
  secretaryRead?: boolean;
  /** Query fields required for a private question on this GET. */
  queryParameters?: string[];
  /** Declared Y.3 outcome confirmation method (e.g. "http_2xx", "webhook_receipt", "poll_status", "erp_business_event"). */
  confirmationMethod?: string;
}

export type ConnectionProof =
  /** A key the service issued, sent in a header: `Authorization: Bearer <key>` unless another header is named. */
  | { kind: "key"; header?: string }
  /** Each request signed by the Standard Webhooks scheme with the connection's signing secret. */
  | { kind: "signed" }
  /** OAuth client credentials: a token asked for at `tokenUrl` with the client's id and secret, sent as a bearer. */
  | { kind: "oauth"; tokenUrl: string; clientId: string; scope?: string };

/** Who may use a connection in their flows. */
export interface ConnectionUsers { everyone: boolean; people: string[]; groups: string[] }

/**
 * What may be sent through a connection. A kind of data is where it comes from: the module whose step or event gave
 * it (`drive`, `mail`, `chat`), `input` for what a person typed when starting a run, `outside` for what another
 * connection answered, `workspace` where the origin cannot be told. `*` allows every kind.
 */
export interface ConnectionData {
  kinds: string[];
  /** The service runs on the company's own machines: what is sent through it does not leave the company. */
  private: boolean;
  /** Where the service keeps and processes what it is sent, as the administrator says it. */
  region?: string;
}

/** When a flow's use of a connection waits for an administrator (AGF-015). */
export interface ConnectionApproval {
  /** A flow's first use waits until an administrator approves that flow for this connection. */
  firstUse: boolean;
  /** Each run that would send data of one of these kinds waits for an approval of its own. */
  kinds: string[];
}

export interface ConnectionLimits {
  /** How long one call may take. */
  timeoutMs: number;
  /** At most this many calls start in a minute, in one server. */
  callsPerMinute?: number;
}

export interface ConnectionHealth { at: number; ok: boolean; status?: number; message?: string }

/** A connection as its administrators see it. Its secrets are only said to be set. */
export interface ConnectionView {
  id: string;
  name: string;
  description?: string;
  address: string;
  proof: ConnectionProof;
  /** Whether the key or the client secret the proof needs is kept. A signed connection needs none of its own. */
  secretSet: boolean;
  operations: ConnectionOperation[];
  users: ConnectionUsers;
  data: ConnectionData;
  approval: ConnectionApproval;
  /** A callback must be signed with the connection's signing secret, by the Standard Webhooks scheme. */
  signedCallbacks: boolean;
  limits: ConnectionLimits;
  enabled: boolean;
  health?: ConnectionHealth;
  version: number;
  createdAt: number;
  changedAt: number;
  changedBy: string;
}

/** What creating a connection, or rotating its secret, answers once: the secret the service signs its callbacks with. */
export interface ConnectionWithSecret extends ConnectionView { signingSecret: string }

/** A connection as someone who may use it in a flow sees it: what a step names, and nothing of how it is reached. */
export interface UsableConnection {
  id: string;
  name: string;
  description?: string;
  operations: ConnectionOperation[];
  /** A flow's first use of it waits for an administrator. */
  needsApproval: boolean;
}

export type ApprovalState = "pending" | "approved" | "declined";

/** A flow's request to use a connection, and what an administrator answered. */
export interface ApprovalView {
  id: string;
  connection: { id: string; name: string };
  flow: { id: string; name: string };
  /** Whose flow it is: whom its runs run as. */
  owner: { id: string; name: string };
  /** `flow`: the flow's use of the connection from now on. `run`: one run that would send data of a kind the policy names. */
  scope: "flow" | "run";
  run?: string;
  /** The kinds of data the run would send, for an approval of one run. */
  kinds?: string[];
  state: ApprovalState;
  requestedAt: number;
  decidedAt?: number;
  decidedBy?: { id: string; name: string };
  note?: string;
}

const shape = (properties: Record<string, JsonSchema>, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false } as const);
const text = { type: "string" };
const id = { type: "string", minLength: 1 };
const time = { type: "number" };
const list = (items: JsonSchema) => ({ type: "array", items });
const person = shape({ id, name: text }, ["id", "name"]);
const kind = { type: "string", pattern: "^(\\*|[a-z][a-z0-9-]{0,63})$" };
const kinds = { ...list(kind), uniqueItems: true, maxItems: 64 };

const operation = shape({
  name: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_.-]{0,63}$", description: "What a step names, such as orders.create." },
  method: { enum: [...operationMethods] },
  path: { type: "string", pattern: "^/[^\\s?#]*$", maxLength: 512, description: "Under the connection's address, such as /orders." },
  description: { type: "string", maxLength: 500 },
  queryParameters: { type: "array", maxItems: 24, uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_.-]{0,63}$" }, description: "Required query field names for an offered GET. When specified the secretary can send only these fields." },
  secretaryRead: { type: "boolean", description: "Offer this read-only GET as a source for a private secretary question, if connection rules allow it. Off by default." },
  writes: { type: "boolean", description: "Whether it changes something at the service. Left out: every method but GET does." },
  confirmationMethod: { type: "string", minLength: 1, maxLength: 64, description: "Declared Y.3 confirmation method for this operation (e.g. http_2xx, webhook_receipt, poll_status, erp_business_event)." },
}, ["name", "method", "path"]);
const proof = {
  type: "object", required: ["kind"], additionalProperties: false,
  properties: {
    kind: { enum: [...proofKinds], description: "key: a key the service issued, in a header. signed: each request signed with the connection's signing secret. oauth: client credentials." },
    header: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9-]{0,63}$", description: "For key: the header the key goes in. Left out: Authorization, as a bearer token." },
    tokenUrl: { type: "string", description: "For oauth: where the token is asked for." },
    clientId: { type: "string", maxLength: 200, description: "For oauth: the client's id." },
    scope: { type: "string", maxLength: 500, description: "For oauth: the scope asked for." },
  },
} as const;
const users = shape({
  everyone: { type: "boolean", description: "Every member of the organization may use it in their flows." },
  people: { ...list(id), uniqueItems: true, maxItems: 500, description: "The ids of the people who may use it." },
  groups: { ...list(id), uniqueItems: true, maxItems: 200, description: "The ids of the groups whose members may use it." },
}, []);
const data = shape({
  kinds: { ...kinds, description: "The kinds of data it may receive, by where data comes from: a module's id (drive, mail, chat), input, outside, workspace, or * for any." },
  private: { type: "boolean", description: "It runs on the company's own machines: what is sent through it does not leave the company." },
  region: { type: "string", maxLength: 80, description: "Where the service keeps and processes what it is sent." },
}, []);
const approval = shape({
  firstUse: { type: "boolean", description: "A flow's first use waits until an administrator approves the flow for this connection." },
  kinds: { ...kinds, description: "Each run that would send data of one of these kinds waits for an approval of its own." },
}, []);
const limits = shape({
  timeoutMs: { type: "integer", minimum: 1000, maximum: 120_000, description: "How long one call may take, in milliseconds. 30,000 when left out." },
  callsPerMinute: { type: "integer", minimum: 1, maximum: 100_000, description: "At most this many calls start in a minute, in one server." },
}, []);
const health = shape({ at: time, ok: { type: "boolean" }, status: { type: "integer" }, message: text }, ["at", "ok"]);

const viewProperties = {
  id, name: text, description: text, address: text, proof, secretSet: { type: "boolean", description: "Whether the key or client secret is kept. It is never shown." },
  operations: list(operation), users, data, approval, signedCallbacks: { type: "boolean" }, limits, enabled: { type: "boolean" }, health,
  version: { type: "integer", minimum: 1 }, createdAt: time, changedAt: time, changedBy: text,
};
const viewRequired = ["id", "name", "address", "proof", "secretSet", "operations", "users", "data", "approval", "signedCallbacks", "limits", "enabled", "version", "createdAt", "changedAt", "changedBy"];
export const connectionSchema = { type: "object", required: viewRequired, properties: viewProperties } as const;
const withSecret = {
  type: "object", required: [...viewRequired, "signingSecret"],
  properties: { ...viewProperties, signingSecret: { type: "string", description: "The secret the service signs its callbacks with, and the workspace its requests of a signed connection. Shown this once." } },
} as const;
const usable = shape({ id, name: text, description: text, operations: list(operation), needsApproval: { type: "boolean" } }, ["id", "name", "operations", "needsApproval"]);
const approvalView = shape({
  id, connection: person, flow: person, owner: person, scope: { enum: ["flow", "run"] }, run: id, kinds,
  state: { enum: ["pending", "approved", "declined"] }, requestedAt: time, decidedAt: time, decidedBy: person, note: text,
}, ["id", "connection", "flow", "owner", "scope", "state", "requestedAt"]);

const fields = {
  name: { type: "string", minLength: 1, maxLength: 80 },
  description: { type: "string", maxLength: 500 },
  address: { type: "string", description: "The service's address, https, such as https://erp.example.com/api. Operations are paths under it." },
  proof,
  secret: { type: "string", minLength: 1, maxLength: 4000, description: "The key (key) or the client secret (oauth). Sealed; never shown again." },
  operations: { ...list(operation), maxItems: 200 },
  users, data, approval,
  signedCallbacks: { type: "boolean", description: "Whether a callback must be signed with the signing secret. On when left out." },
  limits,
  enabled: { type: "boolean" },
};

/** The ids and the wire schemas of the capabilities of connections and approvals. */
export const connectionOperations = {
  adminList: { id: "automation.admin.connection.list", input: shape({}, []), output: list(connectionSchema) },
  adminCreate: { id: "automation.admin.connection.create", input: shape(fields, ["name", "address", "proof"]), output: withSecret },
  adminUpdate: {
    id: "automation.admin.connection.update",
    input: shape({
      id, expectedVersion: { type: "integer", minimum: 1 }, ...fields,
      description: { type: ["string", "null"], maxLength: 500 },
      secret: { type: ["string", "null"], maxLength: 4000, description: "A new key or client secret, sealed and never shown; null forgets the one kept." },
    }, ["id", "expectedVersion"]),
    output: connectionSchema,
  },
  adminRemove: { id: "automation.admin.connection.remove", input: shape({ id }, ["id"]), output: shape({ removed: id }, ["removed"]) },
  adminTest: {
    id: "automation.admin.connection.test",
    input: shape({ id, operation: { type: "string", description: "The operation to ask with GET. Left out: the address itself." } }, ["id"]),
    output: shape({ ok: { type: "boolean" }, status: { type: "integer" }, message: text, connection: connectionSchema }, ["ok", "connection"]),
  },
  adminRotate: { id: "automation.admin.connection.rotate", input: shape({ id }, ["id"]), output: withSecret },
  list: { id: "automation.connection.list", input: shape({}, []), output: list(usable) },
  approvalList: {
    id: "automation.admin.approval.list",
    input: shape({ state: { enum: ["pending", "approved", "declined"] }, connection: id, flow: id }, []),
    output: list(approvalView),
  },
  approvalDecide: {
    id: "automation.admin.approval.decide",
    input: shape({ id, decision: { enum: ["approve", "decline"] }, note: { type: "string", maxLength: 500, description: "Why, for the flow's owner to read." } }, ["id", "decision"]),
    output: approvalView,
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "input" | "output">>;

const stepFields = {
  connection: { type: "string", minLength: 1, description: "The connection's id, from automation.connection.list." },
  operation: { type: "string", minLength: 1, description: "One of the connection's operations, by its name." },
  body: { type: "object", description: "What is sent, by name: the fields of the request's JSON body; for GET and DELETE, the query parameters." },
};

/** The two steps a flow calls out with: the functions `automation.connection.call:1@default` and `automation.connection.wait:1@default`. */
export const connectionSteps = {
  call: {
    id: "automation.connection.call",
    input: shape(stepFields, ["connection", "operation"]),
    output: shape({ status: { type: "integer", description: "The HTTP status the service answered with." }, body: { description: "What the service answered: JSON as it is, other text as a string." } }, ["status"]),
  },
  wait: {
    id: "automation.connection.wait",
    input: shape({
      ...stepFields,
      timeoutSeconds: { type: "integer", minimum: 1, description: "How long to wait for the callback, within what the organization allows. Left out: the organization's limit, 24 hours by default." },
      schema: { type: "object", description: "A JSON Schema the callback's body must match. Left out: any JSON." },
    }, ["connection", "operation"]),
    output: shape({
      state: { enum: ["received", "timeout"], description: "received: the service called back. timeout: the time ran out; branch on it with a Check if." },
      status: { type: "integer", description: "The HTTP status the service answered the call with." },
      body: { description: "The callback's body, when one was received." },
    }, ["state", "status"]),
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "input" | "output">>;

/** The ids of the steps that go through a connection, for the runner and the page: its two own and, since F4, sending a message to an agent. */
export const connectionStepIds: readonly string[] = [connectionSteps.call.id, connectionSteps.wait.id, agentSteps.send.id];

/** The names of the headers a waiting step tells the service its callback address in. */
export const callbackHeaders = { url: "workspace-callback-url", expires: "workspace-callback-expires" } as const;

export const connectionEvents = {
  changed: {
    type: "automation.connection.changed", version: 1, resource: "automation.connection",
    description: "An outside connection for flows was added, changed, tested, removed, or its signing secret rotated. Names the connection and what changed, never a secret.",
    data: shape({ connection: id, change: { enum: ["created", "updated", "removed", "tested", "rotated"] }, fields: list(text) }, ["connection", "change", "fields"]),
  },
  approvalRequested: {
    type: "automation.approval.requested", version: 1, resource: "automation.approval",
    description: "A flow reached a connection whose use waits for an administrator: its run waits, and its owner and the administrators are told which flow and which connection.",
    data: shape({ id, connection: id, flow: id, owner: id, scope: { enum: ["flow", "run"] }, run: id }, ["id", "connection", "flow", "owner", "scope"]),
  },
  approvalDecided: {
    type: "automation.approval.decided", version: 1, resource: "automation.approval",
    description: "An administrator approved or declined a flow's use of a connection. Names who decided; the runs that waited go on or fail with the reason.",
    data: shape({ id, connection: id, flow: id, owner: id, decision: { enum: ["approved", "declined"] }, by: id }, ["id", "connection", "flow", "owner", "decision", "by"]),
  },
  callbackReceived: {
    type: "automation.callback.received", version: 1, resource: "automation.run",
    description: "An outside service called a waiting step's address with a body that was accepted, and the run goes on. Names the run and the connection, never the body.",
    data: shape({ id, run: id, flow: id, connection: id }, ["id", "run", "flow", "connection"]),
  },
  callbackRefused: {
    type: "automation.callback.refused", version: 1, resource: "automation.run",
    description: "A call to a waiting step's address was refused: its signature was wrong, the address was used already, its time had run out, or its body did not match.",
    data: shape({ id, run: id, flow: id, connection: id, reason: { enum: ["signature", "used", "late", "body", "cancelled"] } }, ["id", "run", "flow", "connection", "reason"]),
  },
  callbackExpired: {
    type: "automation.callback.expired", version: 1, resource: "automation.run",
    description: "A waiting step's time ran out before the service called back, and the run goes on along its timeout branch.",
    data: shape({ id, run: id, flow: id, connection: id }, ["id", "run", "flow", "connection"]),
  },
} as const satisfies Record<string, EventDefinition>;
