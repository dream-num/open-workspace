import type { IncomingMessage } from "node:http";
import type { Principal, TaskCredential } from "@open-workspace/core/api";
import type { AuthorizationDetail, GrantItem } from "@open-workspace/core/grant";
import type { MentionTask } from "@open-workspace/core/mention-task";
import { token } from "./module.ts";

export type TaskBinding = Omit<TaskCredential, "scopes">;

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

/** Automation owns the live state and admission snapshot. Consent also needs the active task before it has a grant. */
export type ReadMentionTask = (workspace: string, task: string, purpose?: "consent") => Promise<MentionTask | undefined>;
export const MENTION_TASK_RECORD = token<ReadMentionTask>("workspace.mention-task-record", "read the bound mention task", "on-use");

/** For adapters that enforce the task's reach on every operation. General sign-in accepts ordinary tokens only. */
export type AuthenticateTaskBearer = (request: Pick<IncomingMessage, "headers">) => Promise<Principal | undefined>;
export const TASK_BEARER = token<AuthenticateTaskBearer>("identity.task-bearer", "authenticate a bearer for task-aware admission", "on-use");
