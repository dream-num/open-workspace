import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Principal, User } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MentionCredentialRecord, TaskBinding, TaskCredentials } from "@open-workspace/server-core/task-credentials";
import type { AppClient, AppGrant, AppsRepository } from "./apps-repository.ts";

const TASK_REFERENCE_LIFE = 10 * 60 * 1000;
const secret = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function taskTokens(repository: AppsRepository,
  standing: (grant: AppGrant, client: AppClient, user: User) => Promise<Principal | null>,
  currentTask: (binding: TaskBinding) => Promise<MentionCredentialRecord | undefined>, lifetimeSeconds: (workspace: string) => Promise<number>, key: () => Buffer) {
  let dispatchKey: Buffer | undefined;
  // An empty or short key would let whoever reads the nonce work the reference out: the deployment's key is 32 bytes.
  const keyed = () => {
    const found = key();
    if (found.length !== 32) throw new WorkspaceError("unavailable", "The deployment secret key must be 32 bytes in base64.");
    return found;
  };
  const referenceFor = (nonce: string) => createHmac("sha256", dispatchKey ??= keyed()).update("mention-reference:" + nonce).digest("base64url");

  async function taskHolder(id: string, kind: "task-reference" | "task-access") {
    const held = await repository.token(id);
    if (!held || held.kind !== kind || !held.task || held.service || held.signIn
      || held.grant.revokedAt !== undefined || held.revokedAt !== undefined || held.expiresAt <= Date.now()) return;
    const task = await currentTask({ workspace: held.grant.workspace, person: held.user.id, client: held.client.id, task: held.task });
    if (!task?.endpoint || task.endpoint !== held.taskRecipient) return;
    const scopes = held.grant.scopes.filter(scope => (scope === "read" || scope === "write")
      && (!held.taskScopes || held.taskScopes.includes(scope)));
    const principal = await standing({ ...held.grant, scopes }, held.client, held.user);
    if (!principal?.via) return;
    return { ...principal, via: { ...principal.via, task: task.id } };
  }

  const taskCredentials: Pick<TaskCredentials, "reference" | "end"> = {
    async reference(binding) {
      const task = await currentTask(binding);
      if (!task?.endpoint) throw new WorkspaceError("forbidden", "This task cannot receive a credential.");
      const recipient = task.endpoint;
      return repository.atomically(async store => {
        if (await store.taskDecision(binding.workspace, binding.task) === "ended") throw new WorkspaceError("forbidden", "This task has ended.");
        const grant = await store.grantOf(binding.workspace, binding.person, binding.client);
        if (!grant || grant.revokedAt !== undefined) throw new WorkspaceError("forbidden", "This task cannot receive a credential.");
        const now = Date.now();
        // Both workers use the nonce that won the insert, even if the reference has already been spent.
        const nonce = secret();
        const kept = await store.putTaskReference(hash(referenceFor(nonce)), grant.id, binding.task, now, now + TASK_REFERENCE_LIFE, nonce, recipient);
        if (!kept) throw new WorkspaceError("forbidden", "This dispatch no longer stands for this recipient.");
        return referenceFor(kept);
      });
    },
    end: (workspace, task) => repository.atomically(store => store.revokeTaskCredentials(workspace, task, Date.now())),
  };

  async function exchange(reference: string, client?: string, scope?: string, beforeExchange?: (workspace: string) => Promise<void>) {
    const id = hash(reference);
    const principal = await taskHolder(id, "task-reference");
    // The connector's client must be named, and be the task's: a reference given to one agent is not another's.
    if (!principal?.workspace || client !== principal.via.client) return;
    await beforeExchange?.(principal.workspace.id);
    const requested = scope === undefined ? principal.scopes : scope.split(" ");
    if (requested.some(value => !principal.scopes.some(granted => granted === value))) return "invalid_scope";
    const scopes = principal.scopes.filter(value => requested.includes(value));
    const seconds = await lifetimeSeconds(principal.workspace.id);
    const access = secret();
    const now = Date.now();
    if (await repository.exchangeTaskReference(id, hash(access), now, now + seconds * 1000, scopes)) {
      return { access, seconds, scopes };
    }
  }

  const authenticate = (access: string) => taskHolder(hash(access), "task-access");
  return { port: taskCredentials, exchange, authenticate };
}
