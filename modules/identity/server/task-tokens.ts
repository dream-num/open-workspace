import { createHash, randomBytes } from "node:crypto";
import type { Principal, User } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MentionTask } from "@open-workspace/core/mention-task";
import type { ResourceRef, ResourceUse } from "@open-workspace/core/resource";
import type { AppClient, AppGrant, AppsRepository } from "./apps-repository.ts";
import type { ReadTask, TaskBinding, TaskCredentials } from "./task-credentials.ts";

const TASK_REFERENCE_LIFE = 10 * 60 * 1000;
const secret = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** A reference and its bearer both bind the immutable person, connector and organization. */
function activeTask(record: MentionTask | undefined, binding: TaskBinding): record is MentionTask {
  return record !== undefined && record.workspace === binding.workspace && record.id === binding.task
    && record.author === binding.person && record.connector === binding.client
    && (record.state === "queued" || record.state === "running" || record.state === "waiting_for_input");
}

function sameResource(left: ResourceRef, right: ResourceRef) {
  return left.workspace === right.workspace && left.type === right.type && left.id === right.id
    && left.source?.connection === right.source?.connection && left.source?.id === right.source?.id;
}

function checkTaskReach(workspace: string, reach: MentionTask["reach"], targets: ResourceRef[], uses: ResourceUse[]) {
  const hasAction = (target: ResourceRef) => uses.some(use => sameResource(target, use.resource));
  const allowed = (use: ResourceUse) => use.resource.workspace === workspace
    && reach.targets.some(target => sameResource(target, use.resource))
    && reach.uses.some(original => original.action === use.action && sameResource(original.resource, use.resource));
  if (!targets.length || !targets.every(hasAction) || !uses.every(allowed)) {
    throw new WorkspaceError("forbidden", "The request is outside this mention task's reach.", { detail: { resolution: "ask_resource_owner" } });
  }
  return reach.items;
}

export function taskTokens(repository: AppsRepository,
  standing: (grant: AppGrant, client: AppClient, user: User) => Promise<Principal | null>, accessLife: number) {
  let readTask: ReadTask | undefined;
  async function currentTask(binding: TaskBinding) {
    const record = await readTask?.(binding.workspace, binding.task);
    return activeTask(record, binding) ? record : undefined;
  }

  async function taskHolder(id: string, kind: "task-reference" | "task-access") {
    const held = await repository.token(id);
    if (!held || held.kind !== kind || !held.task || held.service || held.signIn
      || held.grant.revokedAt !== undefined || held.revokedAt !== undefined || held.expiresAt <= Date.now()) return;
    const task = await currentTask({ workspace: held.grant.workspace, person: held.user.id, client: held.client.id, task: held.task });
    if (!task) return;
    const scopes = held.grant.scopes.filter(scope => scope === "read" || scope === "write");
    const principal = await standing({ ...held.grant, scopes }, held.client, held.user);
    if (!principal?.via) return;
    return { principal: { ...principal, via: { ...principal.via, task: task.id } }, task };
  }

  const taskCredentials: TaskCredentials = {
    registerTasks(read) {
      if (readTask) throw new Error("Two modules supply mention tasks to Identity.");
      readTask = read;
    },
    async reference(binding) {
      if (!await currentTask(binding)) throw new WorkspaceError("forbidden", "This task cannot receive a credential.");
      const reference = secret();
      await repository.atomically(async store => {
        const grant = await store.grantOf(binding.workspace, binding.person, binding.client);
        if (!grant || grant.revokedAt !== undefined) throw new WorkspaceError("forbidden", "This task cannot receive a credential.");
        const now = Date.now();
        // Dispatch can be retried after a lost response. Only its newest credential may stand.
        await store.revokeTaskCredentials(binding.workspace, binding.task, now);
        await store.putTaskReference(hash(reference), grant.id, binding.task, now, now + TASK_REFERENCE_LIFE);
      });
      return reference;
    },
    end: (workspace, task) => repository.revokeTaskCredentials(workspace, task, Date.now()),
    async resolve(access) {
      const held = await taskHolder(hash(access), "task-access");
      if (!held) return;
      return { principal: held.principal, checkReach: (targets, uses) => checkTaskReach(held.task.workspace, held.task.reach, targets, uses) };
    },
  };

  async function exchange(reference: string, client?: string) {
    const id = hash(reference);
    const held = await taskHolder(id, "task-reference");
    if (!held || (client !== undefined && client !== held.principal.via.client)) return;
    const access = secret();
    const now = Date.now();
    if (await repository.exchangeTaskReference(id, hash(access), now, now + accessLife)) return access;
  }

  return { port: taskCredentials, exchange };
}
