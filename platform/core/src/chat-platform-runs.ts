import type { CapabilityDefinition } from "./capability.ts";
import { taskStates, type TaskState } from "./task.ts";

/** One task per verified (installationId, deliveryId). Its principal carries the speaker's delegation to the bot. */
export const platformAgentRunTask = "identity.platform.agent.run";
export interface PlatformAgentRunTask {
  installationId: string;
  deliveryId: string;
}
export const platformAgentRunTaskSchema = {
  type: "object", additionalProperties: false, required: ["installationId", "deliveryId"],
  properties: {
    installationId: { type: "string", minLength: 1, description: "The local installation id from the mention event subject." },
    deliveryId: { type: "string", minLength: 1, description: "The signed delivery id within that installation. Retries identify the same task and its original reply thread." },
  },
};

/** Deliver progress and answers to the stored conversation and thread. A no_model refusal goes only to the speaker. */
export const platformSendTask = "identity.platform.send";

export const platformTaskPage = (id: string) => "#/platform-task/" + encodeURIComponent(id);

export interface PlatformTaskView {
  id: string;
  state: TaskState | "waiting_for_input" | "cancelling";
  mention: string;
  platform: string;
  installation: string;
  conversation: string;
  /** The question the agent waits on, for the person the task runs for alone. */
  question?: string;
  /** The id of the approval that question asks for, which `identity.platform.task.answer` decides. */
  ask?: string;
  /** What the asked call would be made with, as JSON text: whom a file is shared with, what is sent. */
  input?: string;
  /** The answer kept for this person alone, where the platform does not prove who spoke and it used their data
   * (requirements-agent-permissions, section 11 item 28). */
  answer?: string;
  /** The kept answer may still be posted to the conversation, with `identity.platform.task.post`. */
  post?: true;
}

/** The person's decision on one approval their agent asked for, as Chat's mention tasks take it. */
export interface PlatformTaskAnswer { id: string; ask: string; allow: boolean }

const text = { type: "string" };
const id = { ...text, minLength: 1 };
const input = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;
const output = {
  type: "object", additionalProperties: false, required: ["id", "state", "mention", "platform", "installation", "conversation"],
  properties: { id, state: { enum: [...taskStates, "waiting_for_input", "cancelling"] }, mention: text, platform: id,
    installation: id, conversation: id, question: text, ask: id, input: text, answer: text, post: { const: true } },
};
// A flow runs as its owner, so it could read the question and decide the agent's write for them: the person does it.
const personal = { module: "identity", version: 1, channels: ["http", "mcp", "cli"], execution: "inline", openWorld: false, input, output,
  leftOut: { automation: "The person the task runs for reads and decides it on the private task page, not a flow acting as them." } } as const;
const command = { ...personal, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;

export const platformTaskCapabilities = {
  get: { ...personal, id: "identity.platform.task.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.task" }],
    description: "Read your task from a verified platform mention, its origin and its current private question." },
  answer: { ...command, id: "identity.platform.task.answer", idempotent: false, acts: [{ act: "resume", resource: "workspace.task" }],
    description: "Allow or decline the write your agent asked about in your waiting platform task, so that it can continue.",
    input: { ...input, required: ["id", "ask", "allow"], properties: { id, ask: { ...id, description: "The approval's id, from the task's ask." },
      allow: { type: "boolean", description: "Whether the asked write may be made." } } } },
  post: { ...command, id: "identity.platform.task.post", effect: "external", openWorld: true, idempotent: true, acts: [{ act: "resume", resource: "workspace.task" }],
    description: "Post the answer your agent kept for you alone to the conversation where you asked, as you chose to. Only a kept answer, while the task still offers it." },
  cancel: { ...command, id: "identity.platform.task.cancel", idempotent: true, acts: [{ act: "cancel", resource: "workspace.task" }],
    description: "Ask your platform task to stop. A task that already ended keeps its final state." },
} satisfies Record<string, CapabilityDefinition>;
