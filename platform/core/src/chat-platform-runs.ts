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
  question?: string;
}

const text = { type: "string" };
const id = { ...text, minLength: 1 };
const input = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;
const output = {
  type: "object", additionalProperties: false, required: ["id", "state", "mention", "platform", "installation", "conversation"],
  properties: { id, state: { enum: [...taskStates, "waiting_for_input", "cancelling"] }, mention: text, platform: id,
    installation: id, conversation: id, question: text },
};
const personal = { module: "identity", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false, input, output } as const;
const command = { ...personal, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;

export const platformTaskCapabilities = {
  get: { ...personal, id: "identity.platform.task.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.task" }],
    description: "Read your task from a verified platform mention, its origin and its current private question." },
  answer: { ...command, id: "identity.platform.task.answer", idempotent: false, acts: [{ act: "resume", resource: "workspace.task" }],
    description: "Answer the current question of your waiting platform task so that your agent can continue.",
    input: { ...input, required: ["id", "answer"], properties: { id, answer: { ...id, pattern: "\\S" } } } },
  cancel: { ...command, id: "identity.platform.task.cancel", idempotent: true, acts: [{ act: "cancel", resource: "workspace.task" }],
    description: "Ask your platform task to stop. A task that already ended keeps its final state." },
} satisfies Record<string, CapabilityDefinition>;
