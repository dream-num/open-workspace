import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { AuthorizationDetail } from "@open-workspace/core/grant";
import type { MentionTask } from "@open-workspace/core/mention-task";
import { mentionGrantDetails, type TaskBinding, type TaskCredentials } from "@open-workspace/server-core/task-credentials";
import type { AppsOptions } from "./apps.ts";

/** Bind the compact consent continuation to exactly the details the task requested. */
export const taskConsentDigest = (details: AuthorizationDetail[]) => createHash("sha256").update(JSON.stringify(details)).digest("base64url");

export function taskConsent(options: AppsOptions, admitted: (workspace: string, client: string) => Promise<{ ok: boolean }>) {
  const { repository, memberships } = options;
  async function current(binding: TaskBinding, purpose?: "consent" | "cancel") {
    const record = await options.readTask?.(binding.workspace, binding.task, purpose);
    if (!record || record.workspace !== binding.workspace || record.id !== binding.task || record.author !== binding.person
      || record.connector !== binding.client) return;
    if (purpose === "cancel") {
      if (record.state !== "cancelled" || !record.cancelPending || !record.grant || !record.endpoint
        || await repository.taskDecision(binding.workspace, binding.task) !== "ended") return;
    } else {
      if (!["queued", "running", "waiting_for_input"].includes(record.state) || await repository.taskDecision(binding.workspace, binding.task) === "ended") return;
      if (!purpose && record.state !== "running" && record.waitReason !== "input") return;
    }
    const member = (await memberships.of(binding.person)).find(entry => entry.id === binding.workspace);
    if (!member || member.role === "guest") return;
    const connector = await options.mentionable?.()?.get(binding.workspace, binding.person, "chat", binding.client);
    if (connector?.kind !== "agent" || connector.id !== binding.client || !(await admitted(binding.workspace, binding.client)).ok) return;
    let client = await repository.client(connector.id);
    if (!client) {
      await repository.ensureTaskClient(connector.id, Date.now());
      client = await repository.client(connector.id);
    }
    if (client?.taskOnly) return record;
  }

  function awaitingGrant(task: MentionTask | undefined): task is MentionTask {
    return task?.state === "queued" || (task?.state === "waiting_for_input" && task.waitReason === "grant");
  }

  const operations: Pick<TaskCredentials, "grantItems" | "consentUrl"> = {
    async grantItems(binding, purpose) {
      const task = await current(binding, purpose ?? "consent");
      const member = (await memberships.of(binding.person)).find(entry => entry.id === binding.workspace);
      const authorization = options.authorization?.();
      if (!task || !member || !authorization?.grantCovers) return [];
      const grant = await repository.grantOf(binding.workspace, binding.person, binding.client);
      if (!grant || grant.revokedAt !== undefined || (purpose === "cancel" && grant.id !== task.grant)) return [];
      const context: ExecutionContext = { workspace: binding.workspace, actor: { id: binding.person, name: binding.person, kind: "person" },
        role: member.role, scopes: grant.scopes.filter(scope => scope === "read" || scope === "write"), channel: "automation", requestId: randomUUID() };
      const details = mentionGrantDetails(task);
      const found = [];
      for (const item of await repository.grantItems(grant.id)) {
        if (purpose === "cancel" && !task.reach.items.includes(item.id)) continue;
        if (item.confirm || item.audience !== undefined || item.revokedAt !== undefined || (item.expiresAt !== undefined && item.expiresAt <= Date.now())) continue;
        for (const detail of details) {
          const target = { workspace: binding.workspace, type: detail.resource.kind, id: detail.resource.id! };
          let covers = false;
          for (const act of detail.actions) {
            if (await authorization.grantCovers(context, item, binding.workspace, act, target)) { covers = true; break; }
          }
          if (covers) { found.push(item); break; }
        }
      }
      return found;
    },
    async consentUrl(binding, details) {
      const task = await current(binding, "consent");
      if (!awaitingGrant(task)) return;
      const expected = mentionGrantDetails(task);
      if (!isDeepStrictEqual(details, expected)) return;
      const params = new URLSearchParams({ response_type: "task_consent", client_id: binding.client,
        state: binding.task, resource: binding.workspace, nonce: taskConsentDigest(expected) });
      return "/#/authorize?" + params;
    },
  };
  return { current, operations, awaitingGrant };
}
