import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  grantedAdminPrivilege,
  isUnrestrictedOrgAdmin,
  type AdminPrivilegeService,
} from "@open-workspace/server-core/admin-roles";
import { agentCall } from "@open-workspace/server-core/agents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ManagersProvider } from "@open-workspace/server-core/requests";
import type { OrganizationTaskReview, ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { AutomationRepository, DocumentFlow } from "./repository.ts";

const TASK_OWNER_ADMIN_PRIVILEGES = ["automation.flows.manage", "admin.services.manage"] as const;

export function taskOwners(
  repository: AutomationRepository,
  memberships?: Memberships,
  accounts?: ServiceAccounts,
  adminPrivileges?: () => AdminPrivilegeService | undefined,
) {
  async function hasTaskOwnerAdminPrivilege(context: ExecutionContext): Promise<boolean> {
    if (context.role === "guest" || context.actor.kind === "service") return false;
    const privs = adminPrivileges?.();
    if (privs) {
      const scope = await privs.scopeForPrivileges(context, TASK_OWNER_ADMIN_PRIVILEGES).catch(() => undefined);
      return scope?.mode === "organization";
    }
    const grant = grantedAdminPrivilege(context);
    if (grant?.mode === "organization" && TASK_OWNER_ADMIN_PRIVILEGES.includes(grant.privilegeId as typeof TASK_OWNER_ADMIN_PRIVILEGES[number])) {
      return true;
    }
    return isUnrestrictedOrgAdmin(context);
  }

  async function validateAppointment(context: ExecutionContext, owner: string | null) {
    if (context.actor.kind !== "person" || agentCall(context) || context.taskId || !(await hasTaskOwnerAdminPrivilege(context)))
      throw new WorkspaceError("forbidden", "An administrator with Flows or Services privileges must appoint the task owner in their own session.");
    const roles = await memberships?.roles?.(context.workspace, owner ? [context.actor.id, owner] : [context.actor.id]);
    const callerRole = roles?.get(context.actor.id);
    if (!callerRole || callerRole === "guest") throw new WorkspaceError("forbidden", "Only an active organization administrator may appoint a task owner.");
    if (owner && (!roles?.has(owner) || roles.get(owner) === "guest")) throw new WorkspaceError("invalid_input", "Choose an active member of this organization as the task owner.");
  }

  function appointable(context: ExecutionContext, owner: string | null, transactional = false) {
    const read = () => validateAppointment(context, owner);
    return transactional && repository.withTransactionReads ? repository.withTransactionReads(read) : read();
  }

  async function effective(flow: DocumentFlow): Promise<OrganizationTaskReview | undefined> {
    if (!flow.enabled || flow.activeRevision === undefined || !flow.service?.reviewActivation || !flow.service.taskOwnerVersion || flow.enabledBy?.kind !== "service") return;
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

  async function inputForReview(run: string, request: string, capability: string, callKey?: string) {
    if (capability !== "mail.message.send") return;
    // The request may be opened before the worker finishes recording the wait. Its running step already has
    // the exact input for this call. Older requests carry only the matching wait once it has been recorded.
    const step = (await repository.steps(run)).find(step => step.state === "waiting" && step.awaiting?.request === request
      || step.state === "running" && callKey === `${run}:${step.key}`);
    if (!step?.input || typeof step.input !== "object") return;
    const { mailbox, to, cc, bcc, subject, text } = step.input as Record<string, unknown>;
    return { mailbox, to, cc, bcc, subject, text };
  }

  async function affected(workspace: string, user: string, admin: boolean) {
    const active = (await repository.documentFlows(workspace)).filter(flow => flow.enabled && flow.service?.reviewActivation);
    if (!admin) return active.filter(flow => flow.service?.taskOwner === user).map(flow => flow.id);
    const configured = active.flatMap(flow => flow.service?.taskOwner ? [flow.service.taskOwner] : []);
    const roles = await memberships?.roles?.(workspace, [...new Set(configured)]);
    return active.filter(flow => {
      const owner = flow.service?.taskOwner;
      return !owner || owner === user || !roles?.has(owner) || roles.get(owner) === "guest";
    }).map(flow => flow.id);
  }

  const managers: ManagersProvider = {
    type: "automation.taskowner",
    async managedBy(context) {
      if (context.actor.kind !== "person" || agentCall(context)) return [];
      const flows = (await repository.documentFlows(context.workspace)).filter(flow => flow.enabled && flow.service?.reviewActivation);
      if (!flows.length) return [];
      const appointed = flows.flatMap(flow => flow.service?.taskOwner ? [flow.service.taskOwner] : []);
      const roles = await memberships?.roles?.(context.workspace, [...new Set([context.actor.id, ...appointed])]);
      const role = roles?.get(context.actor.id);
      if (!role || role === "guest") return [];
      const isAdmin = await hasTaskOwnerAdminPrivilege(context);
      return flows.filter(flow => {
        const owner = flow.service?.taskOwner;
        const active = owner && roles?.get(owner);
        return active && active !== "guest" ? owner === context.actor.id : isAdmin;
      }).map(flow => flow.id);
    },
    async people(workspace, id) {
      const flow = await repository.documentFlow(workspace, id);
      return flow ? (await effective(flow))?.approvers ?? [] : [];
    },
  };
  async function reportReviewer(flow: DocumentFlow) {
    const review = await effective(flow);
    if (!review?.approvers.length) return;
    if (!review.owner) return {};
    const [person] = await memberships!.people(flow.workspace, [review.owner]);
    return { reviewer: { id: review.owner, name: person?.name ?? review.owner } };
  }
  return { appointable, effective, managers, forRun, inputForReview, affected, reportReviewer };
}
export type TaskOwners = ReturnType<typeof taskOwners>;
