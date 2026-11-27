import type { IncomingMessage } from "node:http";
import type { Principal, TaskCredential } from "@open-workspace/core/api";
import { authorizationDetailType, type AuthorizationDetail, type GrantItem } from "@open-workspace/core/grant";
import type { MentionTask } from "@open-workspace/core/mention-task";
import { token } from "./module.ts";

export type TaskBinding = Omit<TaskCredential, "scopes">;

/**
 * What a first mention asks its author to grant (AGP-083): to read the thread, to reply in it, and to read each file
 * named. Identity builds the consent from it and Automation the task's reach, so the two cannot differ. A reply reaches
 * people, so it is asked for the organization's people: an item of its own, which the author can take back alone.
 */
export function mentionGrantDetails(task: Pick<MentionTask, "thread" | "files">): AuthorizationDetail[] {
  return [
    { type: authorizationDetailType, resource: { kind: "chat.thread", id: task.thread }, actions: ["read"] },
    { type: authorizationDetailType, resource: { kind: "chat.thread", id: task.thread }, actions: ["reply"], audience: "organization" },
    ...task.files.map((id): AuthorizationDetail => ({ type: authorizationDetailType, resource: { kind: "drive.file", id }, actions: ["read"] })),
  ];
}

export interface TaskCredentials {
  /** Current covering items for the author's thread and named files. */
  grantItems(binding: TaskBinding): Promise<GrantItem[]>;
  consentUrl(binding: TaskBinding, details: AuthorizationDetail[]): Promise<string | undefined>;
  /** The task id identifies the logical send across delivery retries. */
  reference(binding: TaskBinding): Promise<string>;
  end(workspace: string, task: string): Promise<void>;
}

/** Automation looks up Identity when dispatching or ending a task, in either module start order. */
export const TASK_CREDENTIALS = token<TaskCredentials>("identity.task-credentials", "issue or end a mention task credential", "on-use");

/**
 * The live task, as Automation keeps it. `endpoint` is the connector's address the task was sent to: a credential is
 * issued for and accepted from that recipient only, and Automation answers nothing once the address changed.
 */
export type MentionCredentialRecord = MentionTask & { endpoint?: string };
/** Automation owns the live state and admission snapshot. Consent also needs the active task before it has a grant. */
export type ReadMentionTask = (workspace: string, task: string, purpose?: "consent") => Promise<MentionCredentialRecord | undefined>;
export const MENTION_TASK_RECORD = token<ReadMentionTask>("workspace.mention-task-record", "read the bound mention task", "on-use");

/** For adapters that enforce the task's reach on every operation. General sign-in accepts ordinary tokens only. */
export type AuthenticateTaskBearer = (request: Pick<IncomingMessage, "headers">) => Promise<Principal | undefined>;
export const TASK_BEARER = token<AuthenticateTaskBearer>("identity.task-bearer", "authenticate a bearer for task-aware admission", "on-use");
