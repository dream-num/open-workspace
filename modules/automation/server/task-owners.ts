import { administers } from "@open-workspace/core/organization";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { agentCall } from "@open-workspace/server-core/agents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ManagersProvider } from "@open-workspace/server-core/requests";
import type { OrganizationTaskReview, ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { AutomationRepository, DocumentFlow } from "./repository.ts";

export function taskOwners(repository: AutomationRepository, memberships?: Memberships, accounts?: ServiceAccounts) {
  async function appointable(context: ExecutionContext, owner: string | null) {
    if (context.actor.kind !== "person" || agentCall(context) || context.taskId || !administers(context.role))
      throw new WorkspaceError("forbidden", "An organization administrator must appoint the task owner in their own session.");
    const roles = await memberships?.roles?.(context.workspace, owner ? [context.actor.id, owner] : [context.actor.id]);
    const administrator = roles?.get(context.actor.id);
    if (!administrator || !administers(administrator)) throw new WorkspaceError("forbidden", "Only a current organization administrator may appoint a task owner.");
    if (owner && (!roles?.has(owner) || roles.get(owner) === "guest")) throw new WorkspaceError("invalid_input", "Choose an active member of this organization as the task owner.");
  }

  async function effective(flow: DocumentFlow): Promise<OrganizationTaskReview | undefined> {
    if (!flow.enabled || !flow.activeRevision || !flow.service?.reviewActivation || !flow.service.taskOwnerVersion || flow.enabledBy?.kind !== "service") return;
    const configured = flow.service.taskOwner;
    const role = configured && (await memberships?.roles?.(flow.workspace, [configured]))?.get(configured);
    const owner = role && role !== "guest" ? configured : undefined;
    const approvers = owner ? [owner] : await memberships?.administrators?.(flow.workspace) ?? [];
    return { flow: flow.id, revision: flow.activeRevision, version: flow.service.taskOwnerVersion, ...(owner && { owner }), approvers };
  }

  async function resolve(workspace: string, id: string, service: string, transactional: boolean) {
    const run = await repository.documentRun(workspace, id);
    if (!run || run.mode !== "live" || !run.reviewActivation || run.actor.kind !== "service" || run.actor.id !== service) return;
    const flow = await repository.documentFlow(workspace, run.flow, transactional ? "share" : undefined);
    if (!flow || flow.enabledBy?.id !== service || flow.activeRevision !== run.revision || flow.service?.reviewActivation !== run.reviewActivation) return;
    const account = await accounts?.of(service);
    if (!account?.active || account.workspace !== workspace || !account.scopes?.includes("write")) return;
    return effective(flow);
  }

  function forRun(workspace: string, id: string, service: string, transactional = false) {
    const read = () => resolve(workspace, id, service, transactional);
    return transactional && repository.withTransactionReads ? repository.withTransactionReads(read) : read();
  }

  const managers: ManagersProvider = {
    type: "automation.taskowner",
    async managedBy(context) {
      if (context.actor.kind !== "person" || agentCall(context)) return [];
      const flows = (await repository.documentFlows(context.workspace)).filter(flow => flow.enabled && flow.service?.reviewActivation);
      const appointed = flows.flatMap(flow => flow.service?.taskOwner ? [flow.service.taskOwner] : []);
      const roles = await memberships?.roles?.(context.workspace, [...new Set([context.actor.id, ...appointed])]);
      const role = roles?.get(context.actor.id);
      if (!role || role === "guest") return [];
      return flows.filter(flow => {
        const owner = flow.service?.taskOwner;
        const active = owner && roles?.get(owner);
        return active && active !== "guest" ? owner === context.actor.id : administers(role);
      }).map(flow => flow.id);
    },
    async people(workspace, id) {
      const flow = await repository.documentFlow(workspace, id);
      return flow ? (await effective(flow))?.approvers ?? [] : [];
    },
  };
  return { appointable, effective, managers, forRun };
}
export type TaskOwners = ReturnType<typeof taskOwners>;
