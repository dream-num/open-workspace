import { A2A_VERSION, type FlowSkill } from "@open-workspace/automation-contracts/agents";
import type { FlowRunView } from "@open-workspace/automation-contracts";
import type { ErrorCode } from "@open-workspace/core/errors";

/*
 * Flows as the skills of an agent, in the Agent2Agent protocol (A2A) 1.0, JSON-RPC binding. What is followed of the
 * specification, as it was read for this package: the Agent Card at `/.well-known/agent-card.json` with
 * `supportedInterfaces` (`url`, `protocolBinding: "JSONRPC"`, `protocolVersion: "1.0"`), `capabilities`
 * (`streaming`, `pushNotifications`, `extendedAgentCard`), `securitySchemes`, `defaultInputModes`,
 * `defaultOutputModes` and `skills`; the methods `SendMessage`, `GetTask`, `CancelTask` and `GetExtendedAgentCard`;
 * the `A2A-Version` header; messages with `ROLE_USER` and `ROLE_AGENT` and parts written `{ text }` or `{ data }`;
 * tasks with `id`, `contextId`, `status { state, message, timestamp }` and `artifacts`, their states `TASK_STATE_*`;
 * the result of SendMessage as `{ task }`; and A2A's error codes -32001 to -32009 beside JSON-RPC's own. It was not
 * checked against another implementation of A2A.
 *
 * The mapping carries no rule of its own: a message is `automation.flow.run`, a task is the run as
 * `automation.run.get` answers it, a cancellation is `automation.run.cancel`, and the skills are
 * `automation.agent.list`, each asked of the pipeline as the caller.
 */

export const A2A_ROUTE = "/workspace-api/a2a";
export const CARD_PATH = "/.well-known/agent-card.json";

/** JSON-RPC's codes and A2A's own, as A2A 1.0 lists them. */
export const rpcCodes = {
  parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603,
  taskNotFound: -32001, taskNotCancelable: -32002, pushNotificationNotSupported: -32003, unsupportedOperation: -32004,
  contentTypeNotSupported: -32005, invalidAgentResponse: -32006, extendedCardNotConfigured: -32007, extensionSupportRequired: -32008, versionNotSupported: -32009,
} as const;
const reasons: Record<number, string> = {
  [-32001]: "TASK_NOT_FOUND", [-32002]: "TASK_NOT_CANCELABLE", [-32004]: "UNSUPPORTED_OPERATION", [-32005]: "CONTENT_TYPE_NOT_SUPPORTED", [-32009]: "VERSION_NOT_SUPPORTED",
};

export type RpcId = string | number | null;
export interface RpcError { jsonrpc: "2.0"; id: RpcId; error: { code: number; message: string; data?: unknown[] } }

/** A JSON-RPC error, with A2A's reason as a google.rpc.ErrorInfo where A2A names one. */
export function rpcError(id: RpcId, code: number, message: string): RpcError {
  const reason = reasons[code];
  return { jsonrpc: "2.0", id, error: { code, message, ...(reason ? { data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "a2a-protocol.org" }] } : {}) } };
}

/** A workspace refusal as JSON-RPC: what the caller may not see is a task that is not there. */
export function errorOfRefusal(id: RpcId, code: ErrorCode, message: string, about: "task" | "message"): RpcError {
  if (about === "task" && (code === "not_found" || code === "forbidden")) return rpcError(id, rpcCodes.taskNotFound, "There is no such task.");
  if (about === "task" && code === "conflict") return rpcError(id, rpcCodes.taskNotCancelable, message);
  if (code === "invalid_input" || code === "not_found" || code === "forbidden" || code === "precondition_failed") return rpcError(id, rpcCodes.invalidParams, message);
  return rpcError(id, rpcCodes.internal, message);
}

export interface RpcRequest { id: RpcId; method: string; params: Record<string, unknown> }

/** A JSON-RPC 2.0 request, or the error that answers what is not one. */
export function requestOf(body: unknown): RpcRequest | RpcError {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return rpcError(null, rpcCodes.invalidRequest, "The request is not a JSON-RPC 2.0 request object.");
  const request = body as Record<string, unknown>;
  const id = typeof request.id === "string" || typeof request.id === "number" ? request.id : null;
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") return rpcError(id, rpcCodes.invalidRequest, "The request is not a JSON-RPC 2.0 request: it needs jsonrpc \"2.0\" and a method.");
  if (request.params !== undefined && (typeof request.params !== "object" || request.params === null || Array.isArray(request.params))) return rpcError(id, rpcCodes.invalidParams, "params is an object.");
  return { id, method: request.method, params: (request.params ?? {}) as Record<string, unknown> };
}

/** Whether the version a request names is the one spoken here. Left out, A2A 1.0 reads it as 0.3, which is not. */
export const versionTaken = (header: string | string[] | undefined) => {
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && (value.trim() === A2A_VERSION || value.trim() === "1");
};

/** The agent card: the public one names no organization and no flow; the extended one, for a caller, lists their skills. */
export function cardOf(origin: string, skills?: FlowSkill[]) {
  return {
    name: "Open Workspace flows",
    description: "Runs the flows people of this workspace offered to agents, as the person whose token calls: each flow is a skill, started by a message whose metadata.skill names it. The extended card, read with GetExtendedAgentCard, lists the caller's skills.",
    supportedInterfaces: [{ url: `${origin}${A2A_ROUTE}`, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
    provider: { organization: "Open Workspace", url: origin },
    version: "1.0.0",
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: true },
    securitySchemes: { workspace: { httpAuthSecurityScheme: { scheme: "Bearer", description: "A token the workspace gave an app or a service account, with the write scope." } } },
    securityRequirements: [{ schemes: { workspace: { list: [] } } }],
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    skills: skills ? skills.map(skillOf) : [{
      id: "flows", name: "Flows", tags: ["workflow", "automation"],
      description: "Runs one of the caller's flows offered to agents. Read the extended card for the caller's flows and name one in the message's metadata.skill.",
    }],
  };
}

const skillOf = (skill: FlowSkill) => ({
  id: skill.id, name: skill.name, description: skill.description, tags: ["flow"], examples: skill.examples,
  inputModes: skill.takesText ? ["text/plain", "application/json"] : ["application/json"], outputModes: ["text/plain", "application/json"],
});

type Part = Record<string, unknown>;

/** What a message asks: the flow and the values it is run with, or why the message cannot run one. */
export function messageInput(params: Record<string, unknown>, skills: FlowSkill[]): { skill: FlowSkill; input: Record<string, unknown> } | { code: number; message: string } {
  const message = params.message as Record<string, unknown> | undefined;
  if (!message || typeof message !== "object" || Array.isArray(message)) return { code: rpcCodes.invalidParams, message: "params.message is needed." };
  if (message.role !== "ROLE_USER") return { code: rpcCodes.invalidParams, message: "The message's role is ROLE_USER." };
  if (typeof message.messageId !== "string" || !message.messageId) return { code: rpcCodes.invalidParams, message: "The message needs a messageId." };
  if (!Array.isArray(message.parts) || !message.parts.length) return { code: rpcCodes.invalidParams, message: "The message has no parts." };
  // A flow holds no conversation: each message starts a task of its own.
  if (message.taskId !== undefined || message.contextId !== undefined) {
    return { code: rpcCodes.unsupportedOperation, message: "This agent starts a new task for each message: a flow holds no conversation, so a message names neither taskId nor contextId." };
  }
  const named = (message.metadata as Record<string, unknown> | undefined)?.skill;
  const skill = typeof named === "string" ? skills.find((entry) => entry.id === named) : skills.length === 1 ? skills[0] : undefined;
  if (!skill) {
    return { code: rpcCodes.invalidParams, message: typeof named === "string"
      ? "There is no such skill for you. Read the extended agent card for your skills."
      : `Name the flow to run in the message's metadata.skill: one of ${skills.map((entry) => entry.id).join(", ") || "none, since you have no flow offered to agents"}.` };
  }
  const parts = message.parts as Part[];
  if (parts.some((part) => typeof part !== "object" || part === null || (!("text" in part) && !("data" in part)))) {
    return { code: rpcCodes.contentTypeNotSupported, message: "A flow takes text and data parts; files are not taken." };
  }
  const data = parts.find((part) => "data" in part && typeof part.data === "object" && part.data !== null && !Array.isArray(part.data))?.data as Record<string, unknown> | undefined;
  if (data) return { skill, input: data };
  const text = parts.filter((part) => typeof part.text === "string").map((part) => part.text as string).join("\n");
  const fields = Object.keys(((skill.input as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}));
  if (!fields.length) return { skill, input: {} };
  if (skill.takesText && fields.length === 1) return { skill, input: { [fields[0]]: text } };
  return { code: rpcCodes.invalidParams, message: `${skill.name} asks for ${fields.join(", ")}: send them as a data part.` };
}

const STATE: Record<string, string> = {
  queued: "TASK_STATE_SUBMITTED", running: "TASK_STATE_WORKING", retrying: "TASK_STATE_WORKING", waiting: "TASK_STATE_WORKING",
  done: "TASK_STATE_COMPLETED", failed: "TASK_STATE_FAILED", cancelled: "TASK_STATE_CANCELED", suppressed: "TASK_STATE_REJECTED",
};
/** Whether a run's task will not change again, or waits: what SendMessage waits for before it answers. */
export const settled = (state: string) => ["done", "failed", "cancelled", "suppressed", "waiting"].includes(state);

/** A run as an A2A task: its state, why it waits or failed, and once done its answer as an artifact. */
export function taskOf(run: Pick<FlowRunView, "id" | "state" | "reason" | "error" | "answer">, at = new Date()) {
  const said = run.state === "failed" ? run.error?.message : run.state === "waiting" || run.state === "suppressed" ? run.reason : undefined;
  const answer = run.state === "done" && run.answer !== undefined ? run.answer : undefined;
  const part = (value: unknown): Part => typeof value === "string" ? { text: value, mediaType: "text/plain" } : { data: value, mediaType: "application/json" };
  return {
    id: run.id, contextId: run.id,
    status: {
      state: STATE[run.state] ?? "TASK_STATE_WORKING", timestamp: at.toISOString(),
      ...(said ? { message: { messageId: `${run.id}:status`, role: "ROLE_AGENT", parts: [{ text: said, mediaType: "text/plain" }] } } : {}),
    },
    ...(answer !== undefined ? { artifacts: [{ artifactId: `${run.id}:answer`, name: "answer", parts: [part(answer)] }] } : {}),
  };
}
