import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { AuthorizationDetail } from "@open-workspace/core/grant";
import type { MentionTask } from "@open-workspace/core/mention-task";
import { mentionGrantDetails, type TaskBinding, type TaskCredentials } from "@open-workspace/server-core/task-credentials";
import { itemCovers } from "@open-workspace/server-core/capabilities";
import type { AppsOptions } from "./apps.ts";

/** Bind the compact consent continuation to exactly the details the task requested. */
export const taskConsentDigest = (details: AuthorizationDetail[]) => createHash("sha256").update(JSON.stringify(details)).digest("base64url");

export function taskConsent(options: AppsOptions, admitted: (workspace: string, client: string) => Promise<{ ok: boolean }>) {
  const { repository, memberships } = options;
  async function current(binding: TaskBinding, purpose?: "consent") {
    const record = await options.readTask?.(binding.workspace, binding.task, purpose);
    if (!record || record.workspace !== binding.workspace || record.id !== binding.task || record.author !== binding.person
      || record.connector !== binding.client) return;
    if (!["queued", "running", "waiting_for_input"].includes(record.state) || await repository.taskDecision(binding.workspace, binding.task) === "ended") return;
    if (!purpose && record.state !== "running" && record.waitReason !== "input") return;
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
    async grantItems(binding) {
      const task = await current(binding, "consent");
      const member = (await memberships.of(binding.person)).find(entry => entry.id === binding.workspace);
      const authorization = options.authorization?.();
      if (!task || !member || !authorization?.grantCovers) return [];
      const grant = await repository.grantOf(binding.workspace, binding.person, binding.client);
      if (!grant || grant.revokedAt !== undefined) return [];
      const context: ExecutionContext = { workspace: binding.workspace, actor: { id: binding.person, name: binding.person, kind: "person" },
        role: member.role, scopes: grant.scopes.filter(scope => scope === "read" || scope === "write"), channel: "automation", requestId: randomUUID() };
      const details = mentionGrantDetails(task);
      const found = [];
      const covers = authorization.grantCovers;
      for (const item of await repository.grantItems(grant.id)) {
        let covering = false;
        for (const detail of details) {
          const target = { workspace: binding.workspace, type: detail.resource.kind, id: detail.resource.id! };
          for (const act of detail.actions) {
            // The pipeline's own test of an item; one limited to an audience covers an ask for the same audience.
            covering ||= await itemCovers(item, act, target.type, target, { now: Date.now(), workspace: binding.workspace,
              audience: limit => isDeepStrictEqual(limit, detail.audience), covers: (each, act, target) => covers(context, each, binding.workspace, act, target) });
          }
        }
        if (covering) found.push(item);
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
