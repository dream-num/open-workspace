import { randomUUID } from "node:crypto";
import { firstFace, type OrganizationAgentProfile } from "@open-workspace/core/agent-face";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MemberResponsibility } from "@open-workspace/core/organization";
import { SHARED_AGENT, serviceAccountEvents, sharedAgentCapabilities, type SharedAgent, type SharedAgents, type SharedAgentUpdate } from "@open-workspace/core/service-account";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Handovers, HandedItem } from "@open-workspace/server-core/handovers";
import { moduleMessages } from "@open-workspace/server-core/localization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { AppsRepository, ServiceAccountEntry, StoredServiceAccount } from "./apps-repository.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

const messages = moduleMessages(english, { "zh-CN": chinese });
type Translate = Awaited<ReturnType<typeof messages>>;
type Create = { name: string; purpose: string; departmentId?: string; responsible: string; agentProfile?: OrganizationAgentProfile };
const resource = (workspace: string, id: string) => ({ workspace, type: SHARED_AGENT, id });
const forbidden = (t: Translate) => new WorkspaceError("forbidden", t("identity.shared.forbidden"));
const missing = (t: Translate) => new WorkspaceError("not_found", t("identity.shared.missing"));
const conflict = (t: Translate) => new WorkspaceError("conflict", t("identity.shared.conflict"));
const invalid = (t: Translate) => new WorkspaceError("invalid_input", t("identity.shared.invalid"));

/** Business custody, separate from OAuth administration and a person's own agent. */
export function sharedAgents(repository: AppsRepository, members: Memberships, privileges?: AdminPrivilegeService, events?: Events) {
  let authorization: Authorization | undefined;
  async function internal(workspace: string, id: string) {
    const role = (await members.roles?.(workspace, [id]))?.get(id);
    return Boolean(role && role !== "guest");
  }
  async function caller(context: ExecutionContext, t: Translate) {
    if (context.actor.kind !== "person" || context.actor.agent || context.delegation || context.flowStep ||
      !await internal(context.workspace, context.actor.id)) throw forbidden(t);
    if (!authorization?.withGrantChanges) throw new WorkspaceError("unavailable", t("identity.shared.unavailable"));
    return authorization;
  }
  async function scope(context: ExecutionContext) {
    const units = await members.listDepartments?.(context.workspace) ?? [];
    const byId = new Map(units.map(unit => [unit.id, unit]));
    const required = ["identity.sharedagents.manage", "identity.serviceaccounts.manage"];
    const access = isUnrestrictedOrgAdmin(context) ? { mode: "organization" } as const
      : await privileges?.scopeForPrivileges(context, required);
    const organization = access?.mode === "organization";
    const covered = access?.mode === "department"
      ? await privileges?.activeScopedDepartmentIds(context.workspace, context.actor.id, required) : undefined;
    const allowed = (id?: string) => organization || Boolean(id && covered?.has(id));
    return { organization, allowed, byId };
  }
  function placement(context: ExecutionContext, account: ServiceAccountEntry, admin: boolean): Placement {
    const manager = admin || context.actor.id === account.responsible;
    return {
      owner: account.responsible, parents: [],
      boundary: {
        id: account.id, ...(manager && { role: "manager" as const }),
        actions: { share: manager, manage_access: manager, list_access: manager },
        permitsGrant: async subject => manager && subject.kind === "user" && subject.id !== account.responsible && await internal(context.workspace, subject.id),
      },
    };
  }
  async function list(context: ExecutionContext): Promise<SharedAgents> {
    const t = await messages(context);
    const auth = await caller(context, t);
    const { workspace } = context;
    const { organization, byId, allowed } = await scope(context);
    const departments = [...byId.values()].filter(unit => allowed(unit.id)).map(unit => ({ id: unit.id, name: unit.displayPath }));
    const entries = await repository.serviceAccountsIn(workspace);
    const placements = new Map(entries.map(entry => [entry.id, placement(context, entry, allowed(entry.departmentId))]));
    const reach = await auth.reach(context, SHARED_AGENT, placements, { listDirectSubjects: true });
    const visible = entries.filter(entry => reach.has(entry.id));
    const active = await members.roles?.(workspace, [...new Set(visible.map(entry => entry.responsible))]);
    const accounts: SharedAgent[] = [];
    const assigned = new Map<string, string[]>();
    for (const account of visible) {
      const { id, name, purpose, state, version, responsible, responsibleName, departmentId, agentProfile, usedAt } = account;
      const canDisable = allowed(departmentId);
      const canManage = canDisable || responsible === context.actor.id;
      if (canManage) {
        const subjects = reach.get(id)?.directSubjects ?? [];
        assigned.set(id, subjects.flatMap(subject => subject.kind === "user" && subject.id !== responsible ? [subject.id] : []));
      }
      const role = active?.get(responsible);
      const isMaintainer = canManage ? assigned.get(id)?.includes(context.actor.id) : reach.get(id)?.role === "editor";
      accounts.push({
        id, name, purpose, state, version, canManage, canDisable,
        ...(isMaintainer && { isMaintainer: true as const }),
        responsible: { id: responsible, name: responsibleName, active: Boolean(role && role !== "guest") },
        ...(departmentId && { departmentId, departmentName: byId.get(departmentId)?.displayPath }),
        ...(agentProfile && { agentProfile }), ...(usedAt !== undefined && { usedAt }),
      });
    }
    const ids = [...new Set([...assigned.values()].flat())];
    const names = new Map((ids.length ? await members.people(workspace, ids) : []).map(person => [person.id, person.name]));
    for (const account of accounts) {
      if (account.canManage) account.maintainers = (assigned.get(account.id) ?? []).map(id => ({ id, name: names.get(id) ?? id }));
    }
    return { accounts, organization, departments };
  }
  async function create(context: ExecutionContext, input: Create) {
    const t = await messages(context);
    const auth = await caller(context, t);
    return auth.withGrantChanges!(async () => {
      const { workspace } = context;
      const { allowed, byId } = await scope(context);
      if (!allowed(input.departmentId) || input.departmentId && !byId.has(input.departmentId)) throw forbidden(t);
      if (!await internal(workspace, input.responsible)) throw invalid(t);
      const id = randomUUID();
      const name = input.name.trim();
      const purpose = input.purpose.trim();
      if (!name || !purpose) throw new WorkspaceError("invalid_input", t("identity.shared.input"));
      const account: StoredServiceAccount = {
        id, workspace, name, purpose, responsible: input.responsible, departmentId: input.departmentId,
        agentProfile: input.agentProfile ?? { face: firstFace(id), persona: "precise" },
        scopes: ["read", "write"], grantId: randomUUID(), state: "active", version: 1, createdBy: context.actor.id, createdAt: Date.now(),
      };
      await repository.createServiceAccount(account);
      await events?.publish(context, serviceAccountEvents.created.type, { account: id }, { subject: id });
      return { id, name };
    });
  }
  async function update(context: ExecutionContext, input: SharedAgentUpdate, from?: string) {
    const t = await messages(context);
    const auth = await caller(context, t);
    return auth.withGrantChanges!(async () => {
      const { workspace } = context;
      const account = await repository.serviceAccount(input.id);
      if (!account || account.workspace !== workspace) throw missing(t);
      const ref = resource(workspace, account.id);
      await auth.check(context, ref, "edit");
      const admin = (await scope(context)).allowed(account.departmentId);
      const manages = admin || account.responsible === context.actor.id;
      const profile = input.name !== undefined || input.purpose !== undefined || input.agentProfile !== undefined;
      const actions = [profile, input.responsible, input.addMaintainer, input.removeMaintainer, input.state].filter(Boolean);
      if (actions.length !== 1) throw new WorkspaceError("invalid_input", t("identity.shared.input"));
      if (!manages && (!profile || account.state !== "active" ||
        input.agentProfile && input.agentProfile.homeSpace !== account.agentProfile?.homeSpace)) throw forbidden(t);
      if (input.state && !admin) throw forbidden(t);
      if (account.version !== input.expectedVersion || from && account.responsible !== from) throw conflict(t);
      const next: StoredServiceAccount = { ...account };
      const fields: string[] = [];
      if (input.name !== undefined) { next.name = input.name.trim(); fields.push("name"); }
      if (input.purpose !== undefined) { next.purpose = input.purpose.trim(); fields.push("purpose"); }
      if (!next.name || !next.purpose) throw new WorkspaceError("invalid_input", t("identity.shared.input"));
      if (input.agentProfile) { next.agentProfile = input.agentProfile; fields.push("agentProfile"); }
      if (input.state) {
        if (input.state === "active" && !await internal(workspace, account.responsible)) throw new WorkspaceError("conflict", t("identity.shared.inactive"));
        next.state = input.state;
        fields.push("state");
      }
      if (input.addMaintainer || input.removeMaintainer || input.responsible) {
        const id = input.addMaintainer ?? input.removeMaintainer ?? input.responsible!;
        if (id === account.responsible || !input.removeMaintainer && !await internal(workspace, id)) throw invalid(t);
        const subject = { kind: "user", id } as const;
        const assigned = (await auth.access(context, ref)).grants.some(grant => grant.subject.kind === "user" && grant.subject.id === id);
        if (input.addMaintainer) {
          if (assigned) throw conflict(t);
          await auth.grant(context, ref, subject, "editor");
        } else if (assigned) {
          await auth.revoke(context, ref, subject);
        } else if (input.removeMaintainer) throw conflict(t);
        if (input.responsible) {
          next.responsible = id;
          fields.push("responsible");
        } else fields.push("maintainers");
      }
      if (!await repository.updateServiceAccount(next, account.version)) throw conflict(t);
      if (input.state === "disabled") await repository.revokeTokensOf(account.grantId, Date.now());
      await events?.publish(context, serviceAccountEvents.changed.type, { account: account.id, fields }, { subject: account.id });
      return { id: account.id, name: next.name };
    });
  }
  const capabilities: Capability[] = [
    { definition: sharedAgentCapabilities.list, run: (_, context) => list(context) },
    { definition: sharedAgentCapabilities.create, run: (input, context) => create(context, input as Create) },
    { definition: sharedAgentCapabilities.update, run: (input, context) => update(context, input as unknown as SharedAgentUpdate) },
  ];
  function link(auth?: Authorization, handovers?: Handovers) {
    authorization = auth;
    auth?.register({
      type: SHARED_AGENT, reviewActions: ["read", "edit", "manage_access"],
      async resolve(workspace, ids, context) {
        const result = new Map<string, Placement>();
        if (workspace !== context.workspace || context.actor.kind !== "person" || context.actor.agent || context.delegation ||
          !await internal(workspace, context.actor.id)) return result;
        const { allowed } = await scope(context);
        for (const id of ids) {
          const account = await repository.serviceAccount(id);
          if (account?.workspace === workspace) result.set(id, placement(context, account, allowed(account.departmentId)));
        }
        return result;
      },
    });
    members.registerDuties?.({
      async preview(workspace, userId) {
        const assigned = new Set(await auth?.directAssignments?.(workspace, SHARED_AGENT, userId));
        const assets: MemberResponsibility[] = [];
        for (const account of await repository.serviceAccountsIn(workspace)) {
          const responsible = account.responsible === userId;
          if (!responsible && !assigned.has(account.id)) continue;
          assets.push({ type: SHARED_AGENT, id: account.id, name: account.name, role: responsible ? "responsible" : "maintainer" });
        }
        return assets;
      },
      async release(context, userId, reason) {
        if (reason === "leaving" && (await repository.serviceAccountsIn(context.workspace)).some(account => account.responsible === userId)) {
          throw new WorkspaceError("conflict", (await messages(context))("identity.shared.handover"));
        }
        await auth?.withdrawAssignments?.(context, SHARED_AGENT, userId);
      },
    });
    handovers?.register({
      module: "identity",
      async handOver(context, from, to) {
        const handed: HandedItem[] = [];
        const kept: HandedItem[] = [];
        for (const account of await repository.serviceAccountsIn(context.workspace)) {
          if (account.responsible !== from) continue;
          const item = { kind: SHARED_AGENT, id: account.id, name: account.name };
          try {
            await update(context, { id: account.id, expectedVersion: account.version, responsible: to.id }, from);
            handed.push(item);
          } catch (error) {
            kept.push({ ...item, reason: error instanceof Error ? error.message : String(error) });
          }
        }
        return { handed, kept };
      },
    });
  }
  async function checkActivity(context: ExecutionContext, id: string) {
    const auth = await caller(context, await messages(context));
    await auth.check(context, resource(context.workspace, id), "read");
  }
  return { capabilities, link, checkActivity };
}
