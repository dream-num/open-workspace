import type { IncomingMessage } from "node:http";
import type { Principal, TaskCredential } from "@open-workspace/core/api";
import { authorizationDetailType, type AuthorizationDetail, type GrantItem } from "@open-workspace/core/grant";
import type { MentionTask } from "@open-workspace/core/mention-task";
import { token } from "./module.ts";

export type TaskBinding = Omit<TaskCredential, "scopes">;

/** The grant acts for dispatch and content reads. File ACL checks use their own vocabulary. */
export function mentionGrantDetails(task: Pick<MentionTask, "thread" | "files">): AuthorizationDetail[] {
  return [
    { type: authorizationDetailType, resource: { kind: "chat.thread", id: task.thread }, actions: ["read", "reply"] },
    ...task.files.map((id): AuthorizationDetail => ({ type: authorizationDetailType, resource: { kind: "drive.file", id }, actions: ["drive.file.read"] })),
  ];
}

export interface TaskCredentials {
  /** Current covering items for the author's thread and named files. */
  grantItems(binding: TaskBinding, purpose?: "cancel"): Promise<GrantItem[]>;
  consentUrl(binding: TaskBinding, details: AuthorizationDetail[]): Promise<string | undefined>;
  /** The task id identifies the logical send across delivery retries. */
  reference(binding: TaskBinding): Promise<string>;
  end(workspace: string, task: string): Promise<void>;
}

/** Automation looks up Identity when dispatching or ending a task, in either module start order. */
export const TASK_CREDENTIALS = token<TaskCredentials>("identity.task-credentials", "issue or end a mention task credential", "on-use");

/** Automation verifies that the pinned endpoint still matches the admitted connector before returning a credential record. */
export type MentionCredentialRecord = MentionTask & { endpoint?: string; grant?: string; cancelPending?: boolean };
/** Consent can read a pre-grant task. Cancellation can read only the snapshot for pending remote cleanup. */
export type ReadMentionTask = (workspace: string, task: string, purpose?: "consent" | "cancel") => Promise<MentionCredentialRecord | undefined>;
export const MENTION_TASK_RECORD = token<ReadMentionTask>("workspace.mention-task-record", "read the bound mention task", "on-use");

/** For adapters that enforce the task's reach on every operation. General sign-in accepts ordinary tokens only. */
export type AuthenticateTaskBearer = (request: Pick<IncomingMessage, "headers">) => Promise<Principal | undefined>;
export const TASK_BEARER = token<AuthenticateTaskBearer>("identity.task-bearer", "authenticate a bearer for task-aware admission", "on-use");
