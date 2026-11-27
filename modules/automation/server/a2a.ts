import { A2A_VERSION, AGENT_TEXT_LIMIT, type AgentState } from "@open-workspace/automation-contracts/agents";

/*
 * The workspace as a client of an outside agent, over the Agent2Agent protocol (A2A) 1.0, JSON-RPC binding.
 * Flows and Chat send a message and follow a task that has not finished. Chat can also cancel a task.
 * Followed from the A2A 1.0 specification as it was read for this package (method names,
 * the `A2A-Version` header, `ROLE_USER`, parts as `{ text }` and `{ data }`, `TASK_STATE_*`, the result as `{ task }`
 * or `{ message }`, and the A2A error codes); it was not checked against another implementation of A2A.
 *
 * What an agent answers is data: it is checked for the shapes below and nothing else is taken from it. Its text and
 * values become the step's output. Chat can show its text as an app's reply. An error names the JSON-RPC code.
 */

export const A2A_HEADER = "a2a-version";

/** A part of a message or an artifact, as A2A 1.0 writes it: its content named by the member it has. */
export type Part = { text: string; mediaType?: string } | { data: unknown; mediaType?: string } | { url: string; mediaType?: string; filename?: string } | { raw: string; mediaType?: string; filename?: string };

/** The JSON-RPC request that sends a message. */
export function sendMessage(request: { id: string; messageId: string; text: string; data?: Record<string, unknown>; contextId?: string; taskId?: string }) {
  const parts: Part[] = [{ text: request.text, mediaType: "text/plain" }, ...(request.data ? [{ data: request.data, mediaType: "application/json" }] : [])];
  return {
    jsonrpc: "2.0", id: request.id, method: "SendMessage",
    params: {
      message: { messageId: request.messageId, role: "ROLE_USER", parts, ...(request.contextId ? { contextId: request.contextId } : {}), ...(request.taskId ? { taskId: request.taskId } : {}) },
      configuration: { acceptedOutputModes: ["text/plain", "application/json"] },
    },
  };
}

/** The JSON-RPC request that reads a task again. */
export const getTask = (id: string, task: string) => ({ jsonrpc: "2.0", id, method: "GetTask", params: { id: task } });

/** The requester stopped the workspace task that owns this A2A task. */
export const cancelTask = (id: string, task: string) => ({ jsonrpc: "2.0", id, method: "CancelTask", params: { id: task } });

/** Find an accepted initial message whose response was lost, without starting work again. */
export const listContextTasks = (id: string, contextId: string) => ({ jsonrpc: "2.0", id, method: "ListTasks",
  params: { contextId, pageSize: 2, historyLength: 0, includeArtifacts: false } });

/** What an agent answered, as the step reads it. */
export type AgentAnswer =
  | { kind: "result"; state: AgentState; task?: string; contextId?: string; text: string; data: unknown[] }
  | { kind: "error"; code: number };

/** A task's states that do not change again, and those where the agent waits for its client. */
const finished = new Set<AgentState>(["completed", "failed", "canceled", "rejected"]);
export const hasEnded = (state: AgentState) => finished.has(state) || state === "input-required" || state === "auth-required";

const STATES: Record<string, AgentState> = {
  TASK_STATE_SUBMITTED: "submitted", TASK_STATE_WORKING: "working", TASK_STATE_COMPLETED: "completed", TASK_STATE_FAILED: "failed",
  TASK_STATE_CANCELED: "canceled", TASK_STATE_REJECTED: "rejected", TASK_STATE_INPUT_REQUIRED: "input-required", TASK_STATE_AUTH_REQUIRED: "auth-required",
};

/** Thrown for an answer that is not A2A 1.0: what is wrong, in the workspace's words. */
export class NotA2a extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export function readContextTask(body: unknown, id: string, contextId: string): AgentAnswer | undefined {
  if (!isObject(body) || body.jsonrpc !== "2.0" || body.id !== id) throw new NotA2a("The agent did not answer this task lookup.");
  if (body.error) return readAnswer(body, id);
  const list = body.result;
  if (!isObject(list) || !Array.isArray(list.tasks) || (list.nextPageToken !== undefined && list.nextPageToken !== "")
    || (list.totalSize !== undefined && list.totalSize !== list.tasks.length) || list.tasks.length > 1) {
    throw new NotA2a("The agent did not identify a single task for this mention.");
  }
  if (!list.tasks.length) return;
  const task: unknown = list.tasks[0];
  if (!isObject(task) || task.contextId !== contextId) throw new NotA2a("The agent returned a task from another context.");
  return readAnswer({ ...body, result: { id: task.id, contextId, status: { state: isObject(task.status) ? task.status.state : undefined } } }, id);
}

const optionalText = (value: unknown, what: string) => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new NotA2a(`${what} is not text.`);
  return value;
};

/** The text and the values of a list of parts. Files are not taken: a step answers text and values. */
function contentOf(parts: unknown, what: string): { text: string[]; data: unknown[] } {
  if (!Array.isArray(parts)) throw new NotA2a(`${what} has no list of parts.`);
  const text: string[] = [];
  const data: unknown[] = [];
  for (const part of parts) {
    if (!isObject(part)) throw new NotA2a(`A part of ${what} is not an object.`);
    // A2A 0.3 wrote a part's kind; 1.0 names it by the member it has.
    if ("kind" in part) throw new NotA2a(`A part of ${what} is written as A2A 0.3 writes one, with a kind.`);
    if ("text" in part) { if (typeof part.text !== "string") throw new NotA2a(`A text part of ${what} holds no text.`); text.push(part.text); }
    else if ("data" in part) data.push(part.data);
    else if (!("url" in part) && !("raw" in part)) throw new NotA2a(`A part of ${what} is none of text, data, url or raw.`);
  }
  return { text, data };
}

const joined = (pieces: string[]) => {
  const text = pieces.filter(Boolean).join("\n\n");
  return text.length > AGENT_TEXT_LIMIT ? text.slice(0, AGENT_TEXT_LIMIT) : text;
};

/** Reads a JSON-RPC answer of `SendMessage` or `GetTask`; throws NotA2a for one that is not A2A 1.0. */
export function readAnswer(body: unknown, id: string): AgentAnswer {
  if (!isObject(body) || body.jsonrpc !== "2.0") throw new NotA2a("The answer is not a JSON-RPC 2.0 response.");
  if (body.id !== id) throw new NotA2a("The answer is for another request.");
  if (isObject(body.error)) {
    if (typeof body.error.code !== "number" || !Number.isInteger(body.error.code)) throw new NotA2a("The error has no code.");
    return { kind: "error", code: body.error.code };
  }
  const result = body.result;
  if (!isObject(result)) throw new NotA2a("The answer has neither a result nor an error.");
  // SendMessage answers { task } or { message }; GetTask answers the task itself.
  const message = isObject(result.message) ? result.message : undefined;
  const task = isObject(result.task) ? result.task : message ? undefined : result;
  if (message) {
    if (message.role !== "ROLE_AGENT") throw new NotA2a("The message answered is not the agent's.");
    const { text, data } = contentOf(message.parts, "the message");
    return { kind: "result", state: "completed", ...(typeof message.taskId === "string" ? { task: message.taskId } : {}), ...(optionalText(message.contextId, "contextId") ? { contextId: message.contextId as string } : {}), text: joined(text), data };
  }
  if (!task || typeof task.id !== "string" || !task.id) throw new NotA2a("The answer is neither a task nor a message.");
  if (!isObject(task.status) || typeof task.status.state !== "string" || !Object.hasOwn(STATES, task.status.state)) throw new NotA2a("The task has no state A2A 1.0 names.");
  const state = STATES[task.status.state];
  const text: string[] = [];
  const data: unknown[] = [];
  if (task.artifacts !== undefined) {
    if (!Array.isArray(task.artifacts)) throw new NotA2a("The task's artifacts are not a list.");
    for (const artifact of task.artifacts) {
      if (!isObject(artifact)) throw new NotA2a("An artifact is not an object.");
      const content = contentOf(artifact.parts, "an artifact");
      text.push(...content.text);
      data.push(...content.data);
    }
  }
  if (isObject(task.status.message)) {
    const content = contentOf(task.status.message.parts, "the task's status message");
    text.push(...content.text);
    data.push(...content.data);
  }
  const contextId = optionalText(task.contextId, "contextId");
  return { kind: "result", state, task: task.id, ...(contextId ? { contextId } : {}), text: joined(text), data };
}

/** What an A2A error code means for the step: the workspace's code and its own words. */
export function errorOf(code: number): { code: "invalid_input" | "not_configured" | "unavailable"; message: string } {
  switch (code) {
    case -32001: return { code: "invalid_input", message: "The agent has no such task (A2A error -32001)." };
    case -32004: case -32005: case -32009:
      return { code: "not_configured", message: `The agent does not take this message as A2A ${A2A_VERSION} sends it (A2A error ${code}).` };
    case -32603: return { code: "unavailable", message: "The agent failed inside (JSON-RPC error -32603)." };
    case -32600: case -32601: case -32602: case -32700:
      return { code: "not_configured", message: `The agent refused the request as JSON-RPC (error ${code}): its address may not be an A2A ${A2A_VERSION} endpoint.` };
    default: return { code: "invalid_input", message: `The agent refused the message (error ${code}).` };
  }
}
