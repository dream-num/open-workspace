import type { Principal, TaskCredential } from "@open-workspace/core/api";
import type { MentionTask } from "@open-workspace/core/mention-task";
import type { ResourceRef, ResourceUse } from "@open-workspace/core/resource";
import { token } from "@open-workspace/server-core/module";

export type TaskBinding = Omit<TaskCredential, "scopes">;
export type ReadTask = (workspace: string, task: string) => Promise<MentionTask | undefined>;

/** Server-side handoff. The task owner supplies its live store once at startup. */
export interface TaskCredentials {
  registerTasks(read: ReadTask): void;
  reference(binding: TaskBinding): Promise<string>;
  end(workspace: string, task: string): Promise<void>;
  /** For AP2. Check its resolved resources, then use the returned grant item ids as the ceiling for this call. */
  resolve(accessToken: string): Promise<{ principal: Principal; checkReach(targets: ResourceRef[], uses: ResourceUse[]): readonly string[] } | undefined>;
}

export const TASK_CREDENTIALS = token<TaskCredentials>("identity.task-credentials", "issue a one-use reference for a mention task");
