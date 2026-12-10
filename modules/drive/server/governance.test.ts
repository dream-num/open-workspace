import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import {
  accessSettingKeys, accessSettings, actions, atLeast, capabilityOf, fixedRole, higher, rank, settingOf,
  type AccessExplanation, type Action, type FileCapabilities, type Role, type Subject,
} from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type WorkspaceRole } from "@open-workspace/core/organization";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import {
  teamDriveEvents, teamDriveGovernanceEvents, teamDriveGovernanceOperations,
  drivePublishOperations, teamDriveOperations,
  type DrivePublishSubmission, type TeamDrive, type TeamDriveGovernance,
} from "@open-workspace/core/team-drives";
import { AUTHORIZATION, type Authorization, type Placement, type Reach, type ResourceResolver } from "@open-workspace/server-core/authorization";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import { readConfig } from "@open-workspace/server-core/config";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { callerOf, DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { Bindings, startModules } from "@open-workspace/server-core/host";
import { localIdentity } from "@open-workspace/server-core/identity";
import { MEMBERSHIPS, type Memberships } from "@open-workspace/server-core/memberships";
import { createContext } from "@open-workspace/server-core/module";
import { createRequests, REQUESTS, type Requests } from "@open-workspace/server-core/requests";
import { memoryRequests } from "@open-workspace/server-core/requests/memory";
import { SERVICE_ACCOUNTS, type ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { TRUSTED_DOMAINS, type TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import { files, teamDrives } from "./index.ts";
import { memoryFiles } from "./memory.ts";
import { FILES_REPOSITORY } from "./repository.ts";

/*
 * Comprehensive Wave 4B tests:
 * 1. Dynamic "members" & "departments" Shared Drive audiences + automatic downward inheritance + guest/service/removed exclusions.
 * 2. Strict NO-UPWARD-LEAKAGE guarantee: direct single-document access inside a Shared Drive never exposes parent folder, siblings, or Drive root.
 * 3. Shared Drive governance get/update (optimistic concurrency, validation, permissions, events).
 * 4. Unified access requests:
 *    - Personal files/folders (owner-only N=1);
 *    - Single file inside Shared Drive with N-approver quorum (N=2, no admin bypass, zero upward leakage);
 *    - Whole Shared Drive with N-approver department_heads quorum -> atomic team_drive_members add -> cascades to all docs inside;
 *    - Cross-organization access requests (`targetWorkspace`) enforcing allowGuests, allowCrossOrganizationRequests,
 *      noExternalSharing sensitivity labels, trustedDomains, suspension check, and scoped guest admission on final approval.
 * 5. Controlled publishing (`drive.publish.request`, `list`, `get`) with N-approver quorum, label attachment,
 *    automatic read-only lock, unlock permissions (drafter forbidden, Drive manager allowed), blob copy, revision check,
 *    self-approval prevention, decline, and cancellation.
 */

interface MemberEntry {
  role: WorkspaceRole;
  state: "active" | "suspended";
  name: string;
  email?: string;
}

interface TestAuthorizationOptions {
  memberships: Memberships;
  serviceAccounts?: ServiceAccounts;
  trustedDomains?: TrustedDomains;
}

/** In-memory Authorization implementation honoring placements, boundaries, restrictions, grants, and transactions. */
function createTestAuthorization(opts: TestAuthorizationOptions): Authorization {
  const resolvers = new Map<string, ResourceResolver>();
  const grants: { workspace: string; type: string; resource: string; subject: Subject; role: Role; grantedBy: string; grantedAt: number }[] = [];

  const sameSubject = (a: Subject, b: Subject) =>
    a.kind === b.kind && ("id" in a ? a.id : undefined) === ("id" in b ? b.id : undefined);
  const subjectKey = (s: Subject) => s.kind === "members" ? "members" : `${s.kind}:${s.id}`;
  const unknown = () => new WorkspaceError("not_found", "There is no such file, or it has not been shared with you.");

  async function subjectsOf(context: ExecutionContext): Promise<Set<string>> {
    if (context.actor.kind === "system") return new Set();
    if (context.actor.kind === "service") return new Set([`user:${context.actor.id}`]);
    const keys = new Set<string>([`user:${context.actor.id}`]);
    if (context.role && context.role !== "guest") keys.add("members");
    for (const groupId of await opts.memberships.groupsOf(context.workspace, context.actor.id)) {
      keys.add(`group:${groupId}`);
    }
    return keys;
  }

  function grantsAt(workspace: string, type: string, resourceId: string, placement: Placement) {
    const explicit = grants.filter((g) => g.workspace === workspace && g.type === type && g.resource === resourceId);
    const creator = placement.boundary?.creatorsManage
      ? placement.boundary.creators?.find((c) => c.resource === resourceId)
      : undefined;
    if (!creator) return explicit;
    const creatorSub: Subject = { kind: "user", id: creator.user };
    if (explicit.some((g) => sameSubject(g.subject, creatorSub))) return explicit;
    return [...explicit, { workspace, type, resource: resourceId, subject: creatorSub, role: "manager" as const, grantedBy: creator.user, grantedAt: creator.createdAt }];
  }

  function decideFor(context: ExecutionContext, type: string, id: string, placement: Placement, subjectKeys: Set<string>) {
    const sources: AccessExplanation["sources"] = [];
    const { boundary } = placement;
    let role: Role | undefined;
    let owner = false;
    if (!boundary?.hidden) {
      owner = !boundary && placement.owner === context.actor.id;
      if (owner) sources.push({ via: "owner", on: id, role: "manager" });
      if (boundary?.role) sources.push({ via: "drive", on: boundary.id, role: boundary.role });
      for (const on of [id, ...placement.parents]) {
        for (const grant of grantsAt(context.workspace, type, on, placement)) {
          if (!subjectKeys.has(subjectKey(grant.subject))) continue;
          const via = on !== id ? "folder" : grant.subject.kind === "user" ? "direct" : grant.subject.kind === "group" ? "group" : "members";
          sources.push({ via, on, role: grant.role, subject: grant.subject });
        }
      }
      role = sources.reduce<Role | undefined>((best, s) => higher(best, s.role), undefined);
    }

    const answers = {} as AccessExplanation["actions"];
    for (const action of actions) {
      if (!role) {
        answers[action] = { allowed: false, limitedBy: { kind: "role", needs: "viewer" } };
        continue;
      }
      if (placement.restrictions?.denyAll || placement.restrictions?.actions?.[action] === false) {
        answers[action] = { allowed: false, limitedBy: { kind: "policy", where: "label" } };
        continue;
      }
      const override = boundary?.actions?.[action];
      if (override !== undefined) {
        answers[action] = override ? { allowed: true } : { allowed: false, limitedBy: { kind: "drive", where: boundary!.id } };
        continue;
      }
      if (action === "delete" && !owner) {
        answers[action] = { allowed: false, limitedBy: { kind: "role", needs: "manager" } };
        continue;
      }
      const fixed = fixedRole[action];
      if (fixed) {
        answers[action] = atLeast(role, fixed) ? { allowed: true } : { allowed: false, limitedBy: { kind: "role", needs: fixed } };
        continue;
      }
      const key = settingOf(action)!;
      const line = higher(accessSettings[key].default, boundary?.floors?.[key]) ?? accessSettings[key].default;
      answers[action] = atLeast(role, line) || role === "manager"
        ? { allowed: true }
        : { allowed: false, limitedBy: { kind: "setting", setting: key, needs: line } };
    }
    const capabilities = Object.fromEntries(
      Object.entries(capabilityOf).map(([name, action]) => [name, answers[action].allowed]),
    ) as unknown as FileCapabilities;
    return { role, owner, sources, answers, capabilities };
  }

  async function resolveOne(context: ExecutionContext, resource: { workspace: string; type: string; id: string }) {
    if (resource.workspace !== context.workspace) throw unknown();
    const resolver = resolvers.get(resource.type);
    if (!resolver) throw new WorkspaceError("unsupported", `No resolver for ${resource.type}`);
    const placement = (await resolver.resolve(context.workspace, [resource.id], context)).get(resource.id);
    if (!placement) throw unknown();
    const subjectKeys = await subjectsOf(context);
    return { placement, decision: decideFor(context, resource.type, resource.id, placement, subjectKeys) };
  }

  async function checkGrantable(context: ExecutionContext, placement: Placement, subject: Subject) {
    if (!placement.boundary && subject.kind === "user" && subject.id === placement.owner) {
      throw new WorkspaceError("conflict", "That is the file's owner.");
    }
    if (placement.restrictions?.permitsGrant && !await placement.restrictions.permitsGrant(subject)) {
      throw placement.restrictions.refusal?.("share") ?? new WorkspaceError("forbidden", "Sensitivity label forbids sharing.");
    }
    if (subject.kind === "user") {
      const m = await opts.memberships.membership?.(context.workspace, subject.id);
      const activeMember = m ? m.state === "active" : (await opts.memberships.of(subject.id)).some((w) => w.id === context.workspace);
      const sa = !activeMember ? await opts.serviceAccounts?.of(subject.id) : undefined;
      if (!activeMember && !(sa?.active && sa.workspace === context.workspace)) {
        throw new WorkspaceError("invalid_input", "Not a member of this organization.");
      }
      await opts.trustedDomains?.checkUser(context.workspace, subject.id, "share");
    }
    if (placement.boundary?.permitsGrant && !await placement.boundary.permitsGrant(subject)) {
      throw new WorkspaceError("forbidden", "The project's policy does not allow that sharing.");
    }
  }

  function listFor(workspace: string, type: string, id: string, placement: Placement) {
    return {
      owner: placement.owner,
      grants: [id, ...placement.parents].flatMap((on) => grantsAt(workspace, type, on, placement).map((g) => ({
        resource: { workspace, type, id: on },
        subject: g.subject,
        role: g.role,
        grantedBy: g.grantedBy,
        grantedAt: g.grantedAt,
        ...(on !== id ? { inherited: on } : {}),
      }))),
      settings: accessSettingKeys.map((key) => ({
        key,
        value: accessSettings[key].default,
        from: "default" as const,
        version: 0,
        choices: accessSettings[key].choices.map((value) => ({ value, available: true })),
      })),
    };
  }

  return {
    register(resolver) { resolvers.set(resolver.type, resolver); },
    async withTransactionReads(work) { return work(); },
    async withGrantChanges(work) { return work(); },
    async check(context, resource, action) {
      const { placement, decision } = await resolveOne(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers[action].allowed) {
        if (decision.answers[action].limitedBy?.kind === "policy" && placement.restrictions?.refusal) {
          throw placement.restrictions.refusal(action);
        }
        throw new WorkspaceError("forbidden", `Action ${action} is forbidden.`);
      }
      return { role: decision.role, owner: decision.owner, capabilities: decision.capabilities };
    },
    async reach(context, type, placements) {
      const subjectKeys = await subjectsOf(context);
      const reached = new Map<string, Reach>();
      for (const [id, placement] of placements) {
        const decision = decideFor(context, type, id, placement, subjectKeys);
        if (!decision.role) continue;
        if (placement.restrictions?.denyAll && !decision.answers.read.allowed) continue;
        reached.set(id, { role: decision.role, owner: decision.owner, capabilities: decision.capabilities });
      }
      return reached;
    },
    async explain(context, resource) {
      const { decision } = await resolveOne(context, resource);
      if (!decision.role) throw unknown();
      return { role: decision.role, owner: decision.owner, sources: decision.sources, actions: decision.answers };
    },
    async access(context, resource) {
      const { placement, decision } = await resolveOne(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers.list_access.allowed) throw new WorkspaceError("forbidden", "Cannot list access.");
      return listFor(context.workspace, resource.type, resource.id, placement);
    },
    async grant(context, resource, subject, role) {
      const { placement, decision } = await resolveOne(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers.share.allowed) throw new WorkspaceError("forbidden", "Cannot share.");
      if (rank(role) > rank(decision.role)) throw new WorkspaceError("forbidden", "Cannot grant above own role.");
      await checkGrantable(context, placement, subject);
      const idx = grants.findIndex((g) => g.workspace === context.workspace && g.type === resource.type && g.resource === resource.id && sameSubject(g.subject, subject));
      const row = { workspace: context.workspace, type: resource.type, resource: resource.id, subject, role, grantedBy: context.actor.id, grantedAt: Date.now() };
      if (idx >= 0) grants[idx] = row;
      else grants.push(row);
      return listFor(context.workspace, resource.type, resource.id, placement);
    },
    async revoke(context, resource, subject) {
      const { placement, decision } = await resolveOne(context, resource);
      if (!decision.role) throw unknown();
      const idx = grants.findIndex((g) => g.workspace === context.workspace && g.type === resource.type && g.resource === resource.id && sameSubject(g.subject, subject));
      if (idx >= 0) grants.splice(idx, 1);
      return listFor(context.workspace, resource.type, resource.id, placement);
    },
    async setSetting() { throw new WorkspaceError("unsupported", "Not needed in test."); },
    async administer(context, resource) {
      if (!administers(context.role)) throw new WorkspaceError("forbidden", "Admin only.");
      const placement = (await resolvers.get(resource.type)!.resolve(context.workspace, [resource.id], context)).get(resource.id);
      if (!placement) throw unknown();
      return listFor(context.workspace, resource.type, resource.id, placement);
    },
    async administerSetting() { throw new WorkspaceError("unsupported", "Not needed in test."); },
    async administerGrant(context, resource, subject, role) {
      if (!administers(context.role)) throw new WorkspaceError("forbidden", "Admin only.");
      const placement = (await resolvers.get(resource.type)!.resolve(context.workspace, [resource.id], context)).get(resource.id);
      if (!placement) throw unknown();
      await checkGrantable(context, placement, subject);
      const idx = grants.findIndex((g) => g.workspace === context.workspace && g.type === resource.type && g.resource === resource.id && sameSubject(g.subject, subject));
      const row = { workspace: context.workspace, type: resource.type, resource: resource.id, subject, role, grantedBy: context.actor.id, grantedAt: Date.now() };
      if (idx >= 0) grants[idx] = row;
      else grants.push(row);
      return listFor(context.workspace, resource.type, resource.id, placement);
    },
    async administerRevoke() { throw new WorkspaceError("unsupported", "Not needed in test."); },
    async sharedWith(context, type) {
      const keys = await subjectsOf(context);
      return [...new Set(grants.filter((g) => g.workspace === context.workspace && g.type === type && keys.has(subjectKey(g.subject))).map((g) => g.resource))];
    },
    async forget(workspace, type, ids) {
      for (let i = grants.length - 1; i >= 0; i--) {
        if (grants[i].workspace === workspace && grants[i].type === type && ids.includes(grants[i].resource)) grants.splice(i, 1);
      }
    },
  };
}

const isError = (code: WorkspaceError["code"]) => (error: unknown) =>
  error instanceof WorkspaceError && error.code === code;

async function createHarness(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "workspace-drive-gov-"));
  const app = fastify();
  const repository = memoryFiles();
  const storage = memoryBlobStores();
  const configuration = await memoryConfiguration([
    ...(files.manifest.configuration ?? []),
    ...(teamDrives.manifest.configuration ?? []),
  ]);

  const orgMembers = new Map<string, Map<string, MemberEntry>>([
    ["org-a", new Map([
      ["ownerA", { role: "owner", state: "active", name: "Owner A", email: "owner@orga.example" }],
      ["adminA", { role: "admin", state: "active", name: "Admin A", email: "admin@orga.example" }],
      ["mgrA", { role: "member", state: "active", name: "Manager A", email: "mgr@orga.example" }],
      ["alice", { role: "member", state: "active", name: "Alice", email: "alice@partner.example" }],
      ["bob", { role: "member", state: "active", name: "Bob", email: "bob@untrusted.example" }],
      ["newcomer", { role: "member", state: "active", name: "Newcomer", email: "new@orga.example" }],
      ["engHead1", { role: "member", state: "active", name: "Eng Head 1", email: "eng1@orga.example" }],
      ["engHead2", { role: "member", state: "active", name: "Eng Head 2", email: "eng2@orga.example" }],
      ["rev1", { role: "member", state: "active", name: "Reviewer 1", email: "rev1@orga.example" }],
      ["rev2", { role: "member", state: "active", name: "Reviewer 2", email: "rev2@orga.example" }],
      ["bystander", { role: "member", state: "active", name: "Bystander", email: "by@orga.example" }],
      ["gus", { role: "guest", state: "active", name: "Guest Gus", email: "gus@guest.example" }],
    ])],
    ["org-b", new Map([
      ["ownerB", { role: "owner", state: "active", name: "Owner B", email: "owner@orgb.example" }],
      ["orgBHead1", { role: "member", state: "active", name: "OrgB Head 1", email: "h1@orgb.example" }],
      ["orgBHead2", { role: "member", state: "active", name: "OrgB Head 2", email: "h2@orgb.example" }],
      ["suspendedInB", { role: "member", state: "suspended", name: "Suspended User", email: "susp@partner.example" }],
    ])],
  ]);

  const departments = new Map<string, Set<string>>([
    ["org-a", new Set(["dept-eng", "dept-eng-backend", "dept-sales"])],
    ["org-b", new Set(["dept-partner"])],
  ]);

  // User -> ordered ancestor department chain (root to leaf)
  const userDeptChains = new Map<string, Map<string, string[]>>([
    ["org-a", new Map([
      ["alice", ["dept-eng", "dept-eng-backend"]],
      ["engHead1", ["dept-eng"]],
      ["engHead2", ["dept-eng"]],
      ["bob", ["dept-sales"]],
    ])],
  ]);

  const deptAdmins = new Map<string, Map<string, string[]>>([
    ["org-a", new Map([
      ["dept-eng", ["engHead1", "engHead2"]],
    ])],
  ]);

  const serviceAccountMap = new Map<string, { id: string; workspace: string; name: string; active: boolean }>([
    ["sa-bot", { id: "sa-bot", workspace: "org-a", name: "Sync Bot", active: true }],
  ]);

  const admittedGuests: { workspace: string; userId: string }[] = [];
  const trustedPartnerDomains = new Map<string, Set<string>>([
    ["org-b", new Set(["partner.example", "orgb.example"])],
  ]);

  const memberships: Memberships = {
    async of(userId) {
      const out = [];
      for (const [wsId, members] of orgMembers) {
        const entry = members.get(userId);
        if (entry?.state === "active") out.push({ id: wsId, name: wsId, role: entry.role });
      }
      return out;
    },
    async administrators(workspace) {
      const members = orgMembers.get(workspace);
      if (!members) return [];
      return [...members.entries()]
        .filter(([, m]) => m.state === "active" && administers(m.role))
        .map(([id]) => id);
    },
    async roles(workspace, userIds) {
      const members = orgMembers.get(workspace);
      const map = new Map<string, WorkspaceRole>();
      if (!members) return map;
      for (const uid of userIds) {
        const entry = members.get(uid);
        if (entry?.state === "active") map.set(uid, entry.role);
      }
      return map;
    },
    async membership(workspace, userId) {
      const entry = orgMembers.get(workspace)?.get(userId);
      return entry ? { role: entry.role, state: entry.state } : undefined;
    },
    async admit() {},
    async invitations() { return []; },
    async answer() { return undefined; },
    async local() { return { id: "org-a", name: "org-a", role: "owner" }; },
    async groupsOf() { return []; },
    async people(workspace, userIds) {
      const members = orgMembers.get(workspace);
      if (!members) return [];
      return userIds
        .map((id) => {
          const entry = members.get(id);
          return entry?.state === "active" ? { id, name: entry.name, ...(entry.email ? { email: entry.email } : {}) } : undefined;
        })
        .filter((p): p is { id: string; name: string; email?: string } => Boolean(p));
    },
    async departmentExists(workspace, departmentId) {
      return Boolean(departments.get(workspace)?.has(departmentId));
    },
    async departmentChain(workspace, target) {
      if (target.user) return userDeptChains.get(workspace)?.get(target.user) ?? [];
      return target.department ? [target.department] : [];
    },
    async departmentAdminUsers(workspace, departmentId) {
      return deptAdmins.get(workspace)?.get(departmentId) ?? [];
    },
    async departmentHeadsOf(workspace, departmentId) {
      return deptAdmins.get(workspace)?.get(departmentId) ?? [];
    },
    async admitGuest(workspace, userId) {
      const members = orgMembers.get(workspace) ?? new Map();
      orgMembers.set(workspace, members);
      const existing = members.get(userId);
      if (existing?.state === "suspended") {
        throw new WorkspaceError("forbidden", "Suspended member cannot be admitted as guest.");
      }
      if (!existing) {
        // Look up profile from any other org so email/name are preserved.
        let profile: MemberEntry | undefined;
        for (const map of orgMembers.values()) {
          if (map.has(userId)) { profile = map.get(userId); break; }
        }
        members.set(userId, {
          role: "guest",
          state: "active",
          name: profile?.name ?? userId,
          ...(profile?.email ? { email: profile.email } : {}),
        });
      }
      admittedGuests.push({ workspace, userId });
    },
  };

  const serviceAccounts: ServiceAccounts = {
    async of(id) { return serviceAccountMap.get(id); },
    async people(ws, ids) {
      return ids.map((id) => serviceAccountMap.get(id)).filter((a) => a?.workspace === ws).map((a) => ({ id: a!.id, name: a!.name }));
    },
    async active(ws) {
      return [...serviceAccountMap.values()].filter((a) => a.workspace === ws && a.active).map(({ id, name }) => ({ id, name }));
    },
  };

  const checkEmailDomain = (workspace: string, email: string | undefined) => {
    const allowed = trustedPartnerDomains.get(workspace);
    if (!allowed) return;
    const domain = email?.split("@")[1]?.toLowerCase();
    if (!domain || !allowed.has(domain)) {
      throw new WorkspaceError("forbidden", `Domain "${domain ?? "unknown"}" is not on the trusted partner domains allowlist.`);
    }
  };

  const trustedDomains: TrustedDomains = {
    async checkAddress(workspace, address) {
      checkEmailDomain(workspace, address);
    },
    async checkAddresses(workspace, addresses) {
      for (const addr of addresses) checkEmailDomain(workspace, addr);
    },
    async checkUser(workspace, userId) {
      const member = orgMembers.get(workspace)?.get(userId);
      if (member && member.role !== "guest") return;
      if (member?.role === "guest") {
        checkEmailDomain(workspace, member.email);
        return;
      }
      // Also check cross-org caller email if known in another org.
      for (const map of orgMembers.values()) {
        const other = map.get(userId);
        if (other) {
          checkEmailDomain(workspace, other.email);
          return;
        }
      }
    },
  };

  const publishedEvents: { workspace: string; type: string; data: Record<string, unknown>; subject?: string }[] = [];
  const declaredEvents = [
    ...(files.manifest.events ?? []),
    ...(teamDrives.manifest.events ?? []),
  ];
  const events: Events = {
    declare() {},
    definitions: () => declaredEvents,
    definition: (type) => declaredEvents.find((e) => e.type === type),
    async publish(context, type, data, options) {
      publishedEvents.push({ workspace: context.workspace, type, data: data as Record<string, unknown>, subject: options?.subject });
      return {
        specversion: "1.0",
        id: options?.id ?? `evt-${publishedEvents.length}`,
        source: `/workspaces/${context.workspace}/modules/drive`,
        type,
        ...(options?.subject ? { subject: options.subject } : {}),
        time: new Date().toISOString(),
        datacontenttype: "application/json",
        data,
        typeversion: 1,
        workspace: context.workspace,
        module: "drive",
        actorid: context.actor.id,
        actorkind: context.actor.kind,
        requestid: context.requestId,
        correlationid: context.correlationId ?? context.requestId,
      };
    },
    subscribe() {},
    listen: () => () => {},
    async dispatch() { return 0; },
    async get() { return undefined; },
    async position() { return undefined; },
    async list() { return []; },
  };

  const authorization = createTestAuthorization({ memberships, serviceAccounts, trustedDomains });
  const requests: Requests = createRequests({
    repository: memoryRequests(),
    events,
    administrators: (ws) => memberships.administrators!(ws),
  });

  const bindings = new Bindings()
    .bind(FILES_REPOSITORY, repository)
    .bind(CONFIGURATION, configuration)
    .bind(BLOB_STORAGE, storage)
    .bind(AUTHORIZATION, authorization)
    .bind(MEMBERSHIPS, memberships)
    .bind(SERVICE_ACCOUNTS, serviceAccounts)
    .bind(TRUSTED_DOMAINS, trustedDomains)
    .bind(EVENTS, events)
    .bind(REQUESTS, requests);

  const host = await startModules(
    [files, teamDrives],
    bindings,
    createContext(readConfig({ WORKSPACE_DATA: dataDir }), app, () => localIdentity(async () => ({ id: "org-a", name: "Org A", role: "owner" }))),
  );

  t.after(async () => {
    await host.close();
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const registry = createRegistry({ checkOutputs: true });
  registry.register(host.started.flatMap(({ running }) => running.capabilities ?? []));

  function as(userId: string, workspace = "org-a", channel: "http" | "mcp" = "http"): ExecutionContext {
    const sa = serviceAccountMap.get(userId);
    if (sa) {
      return contextFor({
        user: { id: sa.id, name: sa.name },
        kind: "service",
        scopes: ["read", "write"],
        workspace: { id: sa.workspace, name: sa.workspace, role: "guest" },
      }, channel);
    }
    const member = orgMembers.get(workspace)?.get(userId);
    return contextFor({
      user: { id: userId, name: member?.name ?? userId },
      kind: "person",
      scopes: ["read", "write"],
      workspace: { id: workspace, name: workspace, role: member?.state === "active" ? member.role : "member" },
    }, channel);
  }

  return {
    execute: registry.execute,
    as,
    repository,
    storage,
    documents: host.find(DOCUMENTS)!,
    requests,
    authorization,
    memberships,
    orgMembers,
    publishedEvents,
    admittedGuests,
  };
}

test("dynamic 'members' audience cascades downward to all docs, while excluding guests, service accounts, and removed members", async (t) => {
  const { execute, as, documents, publishedEvents, repository } = await createHarness(t);

  const created = await execute(teamDriveOperations.create.id, { name: "Company Policies" }, as("mgrA")) as TeamDrive;
  const folder = await execute("drive.folder.create", { name: "HR", folder: created.id }, as("mgrA")) as { id: string };
  const doc = await documents.create(
    callerOf(as("mgrA")),
    { id: "doc-handbook", kind: "doc", name: "Handbook", parentId: folder.id },
    { snapshot: { title: "Employee Handbook v1" }, preview: "Employee Handbook v1" },
  );

  // Initially defaultAudience is "none": alice has no visibility at all.
  assert.deepEqual(await execute(teamDriveOperations.list.id, {}, as("alice")), []);
  await assert.rejects(execute(teamDriveOperations.get.id, { id: created.id }, as("alice")), isError("not_found"));
  await assert.rejects(execute("drive.file.read", { id: doc.id }, as("alice")), isError("not_found"));

  // Non-member cannot read or update governance; invalid inputs are rejected.
  await assert.rejects(execute(teamDriveGovernanceOperations.get.id, { id: created.id }, as("alice")), isError("not_found"));
  await assert.rejects(execute(teamDriveGovernanceOperations.update.id, {
    id: created.id, governance: { defaultAudience: "members" }, expectedVersion: 0,
  }, as("alice")), isError("not_found"));
  await assert.rejects(execute(teamDriveGovernanceOperations.update.id, {
    id: created.id, governance: { ownerDepartmentId: "dept-does-not-exist" }, expectedVersion: 0,
  }, as("mgrA")), isError("invalid_input"));
  await assert.rejects(execute(teamDriveGovernanceOperations.update.id, {
    id: created.id, governance: { accessApproval: { approverUserIds: ["gus"] } }, expectedVersion: 0,
  }, as("mgrA")), isError("invalid_input"));
  await assert.rejects(execute(teamDriveGovernanceOperations.update.id, {
    id: created.id, governance: { accessApproval: { requiredApprovals: 99 } }, expectedVersion: 0,
  }, as("mgrA")), isError("invalid_input"));

  // Manager updates governance to defaultAudience: "members" (viewer) and allows guests on settings to prove guests STILL don't get defaultAudience.
  const afterSettings = await execute(teamDriveOperations.update.id, {
    id: created.id, settings: { allowGuests: true }, expectedVersion: 0,
  }, as("mgrA")) as TeamDrive;
  assert.equal(afterSettings.settingsVersion, 1);

  // Stale expectedVersion returns conflict.
  await assert.rejects(execute(teamDriveGovernanceOperations.update.id, {
    id: created.id, governance: { defaultAudience: "members", defaultAudienceRole: "viewer" }, expectedVersion: 0,
  }, as("mgrA")), isError("conflict"));

  const updated = await execute(teamDriveGovernanceOperations.update.id, {
    id: created.id,
    governance: { defaultAudience: "members", defaultAudienceRole: "viewer" },
    expectedVersion: 1,
  }, as("mgrA")) as TeamDrive;
  assert.equal(updated.settingsVersion, 2);
  assert.equal(updated.governance?.defaultAudience, "members");
  assert.equal(updated.governance?.defaultAudienceRole, "viewer");
  assert.ok(publishedEvents.some((e) => e.type === teamDriveGovernanceEvents.governanceChanged.type && e.data.id === created.id && e.data.settingsVersion === 2));

  // Org admin can read and update governance without being an explicit drive manager.
  const govView = await execute(teamDriveGovernanceOperations.get.id, { id: created.id }, as("adminA")) as { id: string; governance: TeamDriveGovernance; settingsVersion: number };
  assert.equal(govView.settingsVersion, 2);
  assert.equal(govView.governance.defaultAudience, "members");

  // Regular members (including brand-new joiner) automatically inherit viewer on the Drive AND every nested folder/doc.
  for (const user of ["alice", "newcomer"]) {
    const listed = await execute(teamDriveOperations.list.id, {}, as(user)) as TeamDrive[];
    assert.deepEqual(listed.map((d) => [d.id, d.role]), [[created.id, "viewer"]]);
    const detail = await execute(teamDriveOperations.get.id, { id: created.id }, as(user)) as TeamDrive;
    assert.equal(detail.role, "viewer");
    assert.equal(detail.governance?.defaultAudience, "members");
    const folderItems = await execute("drive.file.list", { folder: folder.id }, as(user)) as { id: string; role: string }[];
    assert.deepEqual(folderItems.map((f) => [f.id, f.role]), [[doc.id, "viewer"]]);
    const content = await execute("drive.file.read", { id: doc.id }, as(user)) as string;
    assert.match(content, /Employee Handbook v1/);
    // Viewer cannot edit or change governance.
    await assert.rejects(execute("drive.file.update", { id: doc.id, name: "Hacked" }, as(user)), isError("forbidden"));
    await assert.rejects(execute(teamDriveGovernanceOperations.update.id, {
      id: created.id, governance: { defaultAudience: "none" }, expectedVersion: 2,
    }, as(user)), isError("forbidden"));
  }

  // Guest NEVER receives defaultAudience (even though allowGuests is true!).
  assert.deepEqual(await execute(teamDriveOperations.list.id, {}, as("gus")), []);
  await assert.rejects(execute(teamDriveOperations.get.id, { id: created.id }, as("gus")), isError("not_found"));
  await assert.rejects(execute("drive.file.read", { id: doc.id }, as("gus")), isError("not_found"));

  // Service account NEVER receives defaultAudience unless explicitly added.
  assert.deepEqual(await execute(teamDriveOperations.list.id, {}, as("sa-bot")), []);
  await assert.rejects(execute(teamDriveOperations.get.id, { id: created.id }, as("sa-bot")), isError("not_found"));
  await assert.rejects(execute("drive.file.read", { id: doc.id }, as("sa-bot")), isError("not_found"));

  // Explicit higher role wins over defaultAudienceRole, and explicit removal blocks defaultAudience!
  await execute(teamDriveOperations.addMember.id, { id: created.id, userId: "alice", role: "contributor" }, as("mgrA"));
  assert.equal((await execute(teamDriveOperations.get.id, { id: created.id }, as("alice")) as TeamDrive).role, "contributor");
  await execute("drive.file.update", { id: doc.id, name: "Handbook v2" }, as("alice"));
  await execute(teamDriveOperations.removeMember.id, { id: created.id, userId: "alice" }, as("mgrA"));
  assert.equal((await repository.teamDrives("org-a", "alice")).find((d) => d.id === created.id)?.removed, true);
  assert.deepEqual(await execute(teamDriveOperations.list.id, {}, as("alice")), []);
  await assert.rejects(execute("drive.file.read", { id: doc.id }, as("alice")), isError("not_found"));
});

test("dynamic 'departments' audience matches ancestor departments and isolates other departments", async (t) => {
  const { execute, as, documents } = await createHarness(t);

  const engDrive = await execute(teamDriveOperations.create.id, { name: "Engineering" }, as("mgrA")) as TeamDrive;
  const specsFolder = await execute("drive.folder.create", { name: "Specs", folder: engDrive.id }, as("mgrA")) as { id: string };
  const archDoc = await documents.create(
    callerOf(as("mgrA")),
    { id: "doc-arch", kind: "doc", name: "Architecture", parentId: specsFolder.id },
    { snapshot: { title: "System Architecture" }, preview: "System Architecture" },
  );

  await execute(teamDriveGovernanceOperations.update.id, {
    id: engDrive.id,
    governance: {
      ownerDepartmentId: "dept-eng",
      defaultAudience: "departments",
      defaultDepartmentIds: ["dept-eng"],
      defaultAudienceRole: "contributor",
      accessApproval: { allowCrossDepartmentRequests: false },
    },
    expectedVersion: 0,
  }, as("mgrA"));

  // alice is in dept-eng-backend (child of dept-eng) -> inherits contributor and cascades to nested docs!
  const aliceDrives = await execute(teamDriveOperations.list.id, {}, as("alice")) as TeamDrive[];
  assert.deepEqual(aliceDrives.map((d) => [d.id, d.role]), [[engDrive.id, "contributor"]]);
  assert.match(await execute("drive.file.read", { id: archDoc.id }, as("alice")) as string, /System Architecture/);
  await execute("drive.file.update", { id: archDoc.id, name: "Architecture v2" }, as("alice"));

  // bob is in dept-sales -> excluded from drive and docs, AND cross-dept access request is blocked when disabled!
  assert.deepEqual(await execute(teamDriveOperations.list.id, {}, as("bob")), []);
  await assert.rejects(execute(teamDriveOperations.get.id, { id: engDrive.id }, as("bob")), isError("not_found"));
  await assert.rejects(execute("drive.file.read", { id: archDoc.id }, as("bob")), isError("not_found"));
  await assert.rejects(execute("drive.access.request", { id: engDrive.id, role: "viewer" }, as("bob")), isError("not_found"));
  await assert.rejects(execute("drive.access.request", { id: archDoc.id, role: "viewer" }, as("bob")), isError("not_found"));
});

test("strict NO-UPWARD-LEAKAGE: N=2 approved single document inside Shared Drive grants doc ONLY, never parent folder, sibling, or Drive", async (t) => {
  const { execute, as, documents, requests, repository } = await createHarness(t);

  const finance = await execute(teamDriveOperations.create.id, { name: "Finance Vault" }, as("mgrA")) as TeamDrive;
  await execute(teamDriveGovernanceOperations.update.id, {
    id: finance.id,
    governance: {
      accessApproval: {
        approverSource: "designated",
        requiredApprovals: 2,
        approverUserIds: ["engHead1", "engHead2"],
      },
    },
    expectedVersion: 0,
  }, as("mgrA"));

  const q4 = await execute("drive.folder.create", { name: "Q4", folder: finance.id }, as("mgrA")) as { id: string };
  const targetDoc = await documents.create(
    callerOf(as("mgrA")),
    { id: "doc-q4-target", kind: "doc", name: "Budget Summary", parentId: q4.id },
    { snapshot: { revenue: 1000 }, preview: "Budget Summary" },
  );
  const siblingDoc = await documents.create(
    callerOf(as("mgrA")),
    { id: "doc-q4-sibling", kind: "doc", name: "Executive Comp", parentId: q4.id },
    { snapshot: { secret: true }, preview: "Executive Comp" },
  );

  // bob requests viewer access to targetDoc ONLY.
  const asked = await execute("drive.access.request", { id: targetDoc.id, role: "viewer", message: "Need Q4 summary" }, as("bob")) as WorkspaceRequest;
  assert.equal(asked.state, "waiting");
  assert.equal(asked.requiredApprovals, 2);
  assert.equal(asked.stages, 1, "N>1 must NOT append an admin escalation bypass stage");

  // Org admin cannot bypass the N=2 quorum!
  await assert.rejects(requests.decide(as("adminA"), asked.id, "approve"), isError("not_found"));

  // 1st designated approver approves -> still waiting, no access yet, cannot double-vote!
  const afterFirst = await requests.decide(as("engHead1"), asked.id, "approve");
  assert.equal(afterFirst.state, "waiting");
  assert.equal(afterFirst.approvals?.length, 1);
  await assert.rejects(requests.decide(as("engHead1"), asked.id, "approve"), isError("conflict"));
  await assert.rejects(execute("drive.file.read", { id: targetDoc.id }, as("bob")), isError("not_found"));

  // 2nd designated approver approves -> approved!
  const afterSecond = await requests.decide(as("engHead2"), asked.id, "approve");
  assert.equal(afterSecond.state, "approved");

  // STRICT NO-UPWARD-LEAKAGE CHECKS:
  // 1. Opening targetDoc SUCCEEDS.
  assert.match(await execute("drive.file.read", { id: targetDoc.id }, as("bob")) as string, /1000/);
  // 2. Opening parent folder Q4 FAILS with not_found.
  await assert.rejects(execute("drive.file.read", { id: q4.id }, as("bob")), isError("not_found"));
  // 3. Opening siblingDoc FAILS with not_found.
  await assert.rejects(execute("drive.file.read", { id: siblingDoc.id }, as("bob")), isError("not_found"));
  // 4. Listing Finance Drive root returns empty (no leakage of targetDoc or siblings under finance.id).
  assert.deepEqual(await execute("drive.file.list", { folder: finance.id }, as("bob")), []);
  // 5. Opening Finance Drive root or calling drive.drive.get FAILS with not_found.
  await assert.rejects(execute("drive.file.read", { id: finance.id }, as("bob")), isError("not_found"));
  await assert.rejects(execute(teamDriveOperations.get.id, { id: finance.id }, as("bob")), isError("not_found"));
  // 6. Finance Drive is excluded from drive.drive.list.
  assert.deepEqual(await execute(teamDriveOperations.list.id, {}, as("bob")), []);
  // 7. bob was NEVER added to team_drive_members.
  const members = await repository.teamDriveMembers("org-a", finance.id);
  assert.equal(members.some((m) => m.userId === "bob"), false);
});

test("whole Shared Drive access request with N=2 department_heads quorum adds member and cascades to all documents inside", async (t) => {
  const { execute, as, documents, requests, publishedEvents } = await createHarness(t);

  const vault = await execute(teamDriveOperations.create.id, { name: "R&D Vault" }, as("mgrA")) as TeamDrive;
  await execute(teamDriveGovernanceOperations.update.id, {
    id: vault.id,
    governance: {
      ownerDepartmentId: "dept-eng",
      accessApproval: {
        approverSource: "department_heads",
        requiredApprovals: 2,
        allowCrossDepartmentRequests: true,
      },
    },
    expectedVersion: 0,
  }, as("mgrA"));

  const sub = await execute("drive.folder.create", { name: "Projects", folder: vault.id }, as("mgrA")) as { id: string };
  const docA = await documents.create(callerOf(as("mgrA")), { id: "rd-a", kind: "doc", name: "Roadmap", parentId: sub.id }, { snapshot: { a: 1 }, preview: "Roadmap" });
  const docB = await documents.create(callerOf(as("mgrA")), { id: "rd-b", kind: "doc", name: "Specs", parentId: vault.id }, { snapshot: { b: 2 }, preview: "Specs" });

  // bob (dept-sales) requests editor access to the WHOLE Shared Drive!
  const asked = await execute("drive.access.request", { id: vault.id, role: "editor", message: "Cross-dept collaboration" }, as("bob")) as WorkspaceRequest;
  assert.equal(asked.state, "waiting");
  assert.equal(asked.requiredApprovals, 2);
  assert.deepEqual(asked.deciders, [{ kind: "managers", type: "drive.governance", id: `${vault.id}:access` }]);

  // Both department heads see the request in their decider queue; unrelated bystander does not.
  assert.ok((await requests.list(as("engHead1"), { role: "decider" })).some((r) => r.id === asked.id));
  assert.ok((await requests.list(as("engHead2"), { role: "decider" })).some((r) => r.id === asked.id));
  assert.deepEqual(await requests.list(as("bystander"), { role: "decider" }), []);

  // After 1st approval, bob still has no access.
  const first = await requests.decide(as("engHead1"), asked.id, "approve");
  assert.equal(first.state, "waiting");
  await assert.rejects(execute(teamDriveOperations.get.id, { id: vault.id }, as("bob")), isError("not_found"));
  await assert.rejects(execute("drive.file.read", { id: docA.id }, as("bob")), isError("not_found"));

  // After 2nd approval, bob is added as contributor and automatically accesses ALL docs inside!
  const second = await requests.decide(as("engHead2"), asked.id, "approve");
  assert.equal(second.state, "approved");
  assert.ok(publishedEvents.some((e) => e.type === teamDriveEvents.memberAdded.type && e.data.id === vault.id && e.data.userId === "bob" && e.data.role === "contributor"));

  const driveView = await execute(teamDriveOperations.get.id, { id: vault.id }, as("bob")) as TeamDrive;
  assert.equal(driveView.role, "contributor");
  assert.match(await execute("drive.file.read", { id: docA.id }, as("bob")) as string, /"a":1/);
  assert.match(await execute("drive.file.read", { id: docB.id }, as("bob")) as string, /"b":2/);
  await execute("drive.file.update", { id: docA.id, name: "Roadmap Updated" }, as("bob"));
});

test("personal document access request routes strictly to owner (N=1) with no upward folder leakage", async (t) => {
  const { execute, as, documents, requests } = await createHarness(t);

  const privateFolder = await execute("drive.folder.create", { name: "Private Notes" }, as("alice")) as { id: string };
  const note = await documents.create(
    callerOf(as("alice")),
    { id: "personal-note", kind: "doc", name: "Draft Note", parentId: privateFolder.id },
    { snapshot: { text: "Personal draft" }, preview: "Personal draft" },
  );

  const asked = await execute("drive.access.request", { id: note.id, role: "viewer" }, as("bob")) as WorkspaceRequest;
  assert.equal(asked.state, "waiting");
  assert.equal(asked.requiredApprovals, undefined);
  assert.deepEqual(asked.deciders, [{ kind: "person", id: "alice" }]);

  // Nobody else in the org can decide stage 0.
  await assert.rejects(requests.decide(as("mgrA"), asked.id, "approve"), isError("not_found"));

  // Owner approves -> bob reads note, still cannot open parent folder.
  const approved = await requests.decide(as("alice"), asked.id, "approve");
  assert.equal(approved.state, "approved");
  assert.match(await execute("drive.file.read", { id: note.id }, as("bob")) as string, /Personal draft/);
  await assert.rejects(execute("drive.file.read", { id: privateFolder.id }, as("bob")), isError("not_found"));
});

test("cross-organization access request enforces allowGuests, allowCrossOrganizationRequests, noExternalSharing, trustedDomains, and admits scoped guest on N approvals", async (t) => {
  const { execute, as, documents, requests, repository, admittedGuests } = await createHarness(t);

  // Set up Org B Shared Drive + docs + a noExternalSharing sensitivity label.
  const orgBDrive = await execute(teamDriveOperations.create.id, { name: "Partner Exchange" }, as("ownerB", "org-b")) as TeamDrive;
  const orgBGeneral = await execute(teamDriveOperations.create.id, { name: "OrgB Internal" }, as("ownerB", "org-b")) as TeamDrive;
  await execute(teamDriveGovernanceOperations.update.id, {
    id: orgBGeneral.id,
    governance: { defaultAudience: "members", defaultAudienceRole: "viewer" },
    expectedVersion: 0,
  }, as("ownerB", "org-b"));

  const sharedDoc = await documents.create(
    callerOf(as("ownerB", "org-b")),
    { id: "orgb-shared-doc", kind: "doc", name: "Partner Spec", parentId: orgBDrive.id },
    { snapshot: { spec: "API v1" }, preview: "Partner Spec" },
  );
  const otherDoc = await documents.create(
    callerOf(as("ownerB", "org-b")),
    { id: "orgb-other-doc", kind: "doc", name: "Internal Margin", parentId: orgBDrive.id },
    { snapshot: { margin: 42 }, preview: "Internal Margin" },
  );
  const secretDoc = await documents.create(
    callerOf(as("ownerB", "org-b")),
    { id: "orgb-secret-doc", kind: "doc", name: "Restricted", parentId: orgBDrive.id },
    { snapshot: { topSecret: true }, preview: "Restricted" },
  );
  await repository.createLabelDefinition("org-b", {
    id: "lbl-internal-only",
    name: "Internal Only",
    description: "No external sharing",
    fields: [],
    rules: { noExternalSharing: true },
    state: "active",
    version: 1,
    createdAt: 1,
    createdBy: "ownerB",
    updatedAt: 1,
    updatedBy: "ownerB",
  });
  await repository.putFileLabel("org-b", {
    fileId: secretDoc.id,
    labelId: "lbl-internal-only",
    values: {},
    updatedAt: 1,
    updatedBy: "ownerB",
  });

  // 1. Blocked while allowGuests is false (fail closed without leaking existence).
  await assert.rejects(execute("drive.access.request", {
    id: sharedDoc.id, role: "viewer", targetWorkspace: "org-b",
  }, as("alice", "org-a")), isError("not_found"));

  // 2. Enable allowGuests, still blocked while allowCrossOrganizationRequests is false.
  await execute(teamDriveOperations.update.id, {
    id: orgBDrive.id, settings: { allowGuests: true }, expectedVersion: 0,
  }, as("ownerB", "org-b"));
  await assert.rejects(execute("drive.access.request", {
    id: sharedDoc.id, role: "viewer", targetWorkspace: "org-b",
  }, as("alice", "org-a")), isError("not_found"));

  // 3. Enable allowCrossOrganizationRequests with N=2 designated approvers in org-b.
  await execute(teamDriveGovernanceOperations.update.id, {
    id: orgBDrive.id,
    governance: {
      accessApproval: {
        approverSource: "designated",
        requiredApprovals: 2,
        approverUserIds: ["orgBHead1", "orgBHead2"],
        allowCrossOrganizationRequests: true,
      },
    },
    expectedVersion: 1,
  }, as("ownerB", "org-b"));

  // 4. Sensitivity label noExternalSharing refuses cross-org request even for trusted partner!
  await assert.rejects(execute("drive.access.request", {
    id: secretDoc.id, role: "viewer", targetWorkspace: "org-b",
  }, as("alice", "org-a")), isError("forbidden"));

  // 5. Untrusted domain user (bob@untrusted.example) is refused by trustedDomains!
  await assert.rejects(execute("drive.access.request", {
    id: sharedDoc.id, role: "viewer", targetWorkspace: "org-b",
  }, as("bob", "org-a")), isError("forbidden"));

  // 6. Suspended member in target org is refused!
  await assert.rejects(execute("drive.access.request", {
    id: sharedDoc.id, role: "viewer", targetWorkspace: "org-b",
  }, as("suspendedInB", "org-a")), isError("forbidden"));

  // 7. Trusted partner alice@partner.example requests viewer on sharedDoc in org-b -> N=2 quorum!
  const asked = await execute("drive.access.request", {
    id: sharedDoc.id, role: "viewer", targetWorkspace: "org-b", message: "Partner review",
  }, as("alice", "org-a")) as WorkspaceRequest;
  assert.equal(asked.workspace, "org-b");
  assert.equal(asked.state, "waiting");
  assert.equal(asked.requiredApprovals, 2);

  // After 1st approval, alice is NOT yet admitted to org-b.
  const first = await requests.decide(as("orgBHead1", "org-b"), asked.id, "approve");
  assert.equal(first.state, "waiting");
  assert.equal(admittedGuests.length, 0);

  // After 2nd approval, alice is admitted as a scoped guest in org-b and granted ONLY sharedDoc!
  const second = await requests.decide(as("orgBHead2", "org-b"), asked.id, "approve");
  assert.equal(second.state, "approved");
  assert.deepEqual(admittedGuests, [{ workspace: "org-b", userId: "alice" }]);

  // alice (now guest in org-b) reads sharedDoc, CANNOT see otherDoc, Partner Exchange drive, or OrgB Internal defaultAudience drive!
  assert.match(await execute("drive.file.read", { id: sharedDoc.id }, as("alice", "org-b")) as string, /API v1/);
  await assert.rejects(execute("drive.file.read", { id: otherDoc.id }, as("alice", "org-b")), isError("not_found"));
  await assert.rejects(execute(teamDriveOperations.get.id, { id: orgBDrive.id }, as("alice", "org-b")), isError("not_found"));
  assert.deepEqual(await execute(teamDriveOperations.list.id, {}, as("alice", "org-b")), []);
});

test("controlled publishing: N=2 approval creates org-owned locked read-only copy with label; drafter cannot edit/unlock while Drive manager can unlock", async (t) => {
  const { execute, as, documents, requests, repository, storage, publishedEvents } = await createHarness(t);

  const policies = await execute(teamDriveOperations.create.id, { name: "Official Policies" }, as("mgrA")) as TeamDrive;
  const subFolder = await execute("drive.folder.create", { name: "Finance", folder: policies.id }, as("mgrA")) as { id: string };

  await repository.createLabelDefinition("org-a", {
    id: "lbl-official",
    name: "Official Policy",
    description: "Published company policy",
    fields: [],
    state: "active",
    version: 1,
    createdAt: 1,
    createdBy: "adminA",
    updatedAt: 1,
    updatedBy: "adminA",
  });

  // Drafter writes a personal draft document.
  const draft = await documents.create(
    callerOf(as("alice")),
    { id: "draft-expense", kind: "doc", name: "Expense Policy 2027", parentId: null },
    { snapshot: { policy: "Max meal $75" }, preview: "Max meal $75" },
  );

  // Controlled publishing fails when disabled on the drive.
  await assert.rejects(execute(drivePublishOperations.request.id, {
    sourceFileId: draft.id, targetDriveId: policies.id,
  }, as("alice")), isError("forbidden"));

  // Enable controlled publishing with N=2 designated approvers, defaultAudience: "members" (viewer), defaultLabelId, and lockOnPublish: true.
  await execute(teamDriveGovernanceOperations.update.id, {
    id: policies.id,
    governance: {
      defaultAudience: "members",
      defaultAudienceRole: "viewer",
      publishApproval: {
        enabled: true,
        approverSource: "designated",
        requiredApprovals: 2,
        approverUserIds: ["rev1", "rev2"],
        defaultLabelId: "lbl-official",
        lockOnPublish: true,
      },
    },
    expectedVersion: 0,
  }, as("mgrA"));

  // Drafter submits draft for publishing into Finance subfolder.
  const submitted = await execute(drivePublishOperations.request.id, {
    sourceFileId: draft.id,
    targetDriveId: policies.id,
    targetFolderId: subFolder.id,
    note: "Final Q4 policy",
  }, as("alice")) as DrivePublishSubmission;
  assert.equal(submitted.status, "waiting");
  assert.equal(submitted.requiredApprovals, 2);
  assert.equal(submitted.approvedCount, 0);
  assert.equal(submitted.publishedFileId, null);
  assert.equal(submitted.labelId, "lbl-official");
  assert.ok(publishedEvents.some((e) => e.type === teamDriveGovernanceEvents.publishRequested.type && e.data.id === submitted.id));

  // Visibility: submitter, reviewers, drive manager, and org admin see it; bystander does NOT.
  for (const viewer of ["alice", "rev1", "rev2", "mgrA", "adminA"]) {
    const listed = await execute(drivePublishOperations.list.id, { targetDriveId: policies.id }, as(viewer)) as { submissions: DrivePublishSubmission[] };
    assert.equal(listed.submissions.length, 1);
    assert.equal(listed.submissions[0].id, submitted.id);
  }
  const bystanderList = await execute(drivePublishOperations.list.id, { targetDriveId: policies.id }, as("bystander")) as { submissions: DrivePublishSubmission[] };
  assert.deepEqual(bystanderList.submissions, []);
  await assert.rejects(execute(drivePublishOperations.get.id, { id: submitted.id }, as("bystander")), isError("not_found"));

  // 1st reviewer approves -> live approvedCount becomes 1, still waiting, nothing published yet.
  const vote1 = await requests.decide(as("rev1"), submitted.requestId, "approve");
  assert.equal(vote1.state, "waiting");
  const afterVote1 = await execute(drivePublishOperations.get.id, { id: submitted.id }, as("adminA")) as DrivePublishSubmission;
  assert.equal(afterVote1.status, "waiting");
  assert.equal(afterVote1.approvedCount, 1);
  assert.equal(afterVote1.publishedFileId, null);
  assert.deepEqual(await execute("drive.file.list", { folder: subFolder.id }, as("mgrA")), []);

  // 2nd reviewer approves -> published into Finance subfolder, labeled, and locked read-only!
  const vote2 = await requests.decide(as("rev2"), submitted.requestId, "approve");
  assert.equal(vote2.state, "approved");

  const completed = await execute(drivePublishOperations.get.id, { id: submitted.id }, as("alice")) as DrivePublishSubmission;
  assert.equal(completed.status, "approved");
  assert.equal(completed.approvedCount, 2);
  assert.ok(completed.publishedFileId);
  const pubId = completed.publishedFileId!;

  assert.ok(publishedEvents.some((e) => e.type === teamDriveGovernanceEvents.publishCompleted.type && e.data.publishedFileId === pubId));
  assert.ok(publishedEvents.some((e) => e.type === "drive.file.locked" && e.data.fileId === pubId && e.data.reason === "approved"));

  // Verify content, label, and lock state.
  assert.match(await execute("drive.file.read", { id: pubId }, as("alice")) as string, /Max meal \$75/);
  const labels = await repository.fileLabels("org-a", pubId);
  assert.deepEqual(labels.map((l) => l.labelId), ["lbl-official"]);
  const lock = await repository.fileLock("org-a", pubId);
  assert.equal(lock?.locked, true);
  assert.equal(lock?.lockReason, "approved");
  assert.equal(lock?.note, "Published to organization shared drive");

  // Original drafter CANNOT edit or unlock the published file!
  await assert.rejects(execute("drive.file.update", { id: pubId, name: "Tampered" }, as("alice")), isError("forbidden"));
  await assert.rejects(execute("drive.file.unlock", { id: pubId, reason: "Trying to unlock" }, as("alice")), isError("forbidden"));

  // Drive manager CANNOT edit while locked (conflict), CAN unlock, and CAN edit after unlocking!
  await assert.rejects(execute("drive.file.update", { id: pubId, name: "Needs Unlock" }, as("mgrA")), isError("conflict"));
  const unlocked = await execute("drive.file.unlock", { id: pubId, reason: "Approved for v2 revision" }, as("mgrA")) as { locked: boolean };
  assert.equal(unlocked.locked, false);
  const renamed = await execute("drive.file.update", { id: pubId, name: "Expense Policy 2027 (Rev 2)" }, as("mgrA")) as { name: string };
  assert.equal(renamed.name, "Expense Policy 2027 (Rev 2)");

  // Test uploaded bytes file publishing copies bytes into an independent blob key.
  const uploaded = await documents.putUpload!(
    callerOf(as("alice")),
    { name: "Template.txt", parentId: null, mediaType: "text/plain" },
    Buffer.from("Official Template Body", "utf8"),
  );
  // A part the file owns beside its content is published with it (OD1), under a key of the published file's own.
  const blobArea = storage.area("blobs");
  const partAt = async (key: string, text: string) => {
    const pending = await blobArea.begin(key);
    await pending.write([Buffer.from(text)], { final: true });
    await pending.commit();
  };
  await partAt(`${uploaded.id}.part-seal`, "seal");
  const seal = { fileId: uploaded.id, name: "a".repeat(64), sha256: "a".repeat(64), size: 4, mediaType: "image/png", blob: `${uploaded.id}.part-seal`, createdBy: "alice", createdAt: 1 };
  assert.equal(await repository.putPart("org-a", seal), true);
  const firstSub = await execute(drivePublishOperations.request.id, {
    sourceFileId: uploaded.id, targetDriveId: policies.id,
  }, as("alice")) as DrivePublishSubmission;
  await requests.decide(as("rev1"), firstSub.requestId, "approve");
  // A part the source gains after it was submitted was seen by no approver: the publication is refused, nothing is published.
  await partAt(`${uploaded.id}.part-late`, "late");
  const late = { ...seal, name: "b".repeat(64), sha256: "b".repeat(64), blob: `${uploaded.id}.part-late`, createdAt: firstSub.createdAt + 1 };
  assert.equal(await repository.putPart("org-a", late), true);
  await assert.rejects(requests.decide(as("rev2"), firstSub.requestId, "approve"), isError("conflict"));
  assert.equal((await execute(drivePublishOperations.get.id, { id: firstSub.id }, as("alice")) as DrivePublishSubmission).publishedFileId, null);
  await requests.cancel(as("alice"), firstSub.requestId);
  // Submitted again as it is now, it is published with both parts.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const uploadSub = await execute(drivePublishOperations.request.id, {
    sourceFileId: uploaded.id, targetDriveId: policies.id,
  }, as("alice")) as DrivePublishSubmission;
  assert.ok(uploadSub.createdAt >= late.createdAt);
  await requests.decide(as("rev1"), uploadSub.requestId, "approve");
  await requests.decide(as("rev2"), uploadSub.requestId, "approve");
  const doneUpload = await execute(drivePublishOperations.get.id, { id: uploadSub.id }, as("alice")) as DrivePublishSubmission;
  assert.ok(doneUpload.publishedFileId);
  const publishedParts = await repository.parts("org-a", doneUpload.publishedFileId!);
  assert.deepEqual(publishedParts.map((part) => [part.name, part.size, part.mediaType]), [[seal.name, 4, "image/png"], [late.name, 4, "image/png"]]);
  assert.ok(publishedParts.every((part) => part.blob !== seal.blob && part.blob !== late.blob), "the published file's parts have bytes of their own");
  assert.ok(await blobArea.stat(publishedParts[0].blob));
  assert.equal(await execute("drive.file.read", { id: doneUpload.publishedFileId! }, as("bystander")), "Official Template Body");
  const srcContent = await repository.content("org-a", uploaded.id);
  const pubContent = await repository.content("org-a", doneUpload.publishedFileId!);
  assert.ok(srcContent?.blob && pubContent?.blob && srcContent.blob !== pubContent.blob);
  assert.ok(await storage.area("blobs").stat(pubContent.blob));

  // Test self-approval block, decline, and cancel!
  const revDraft = await documents.create(
    callerOf(as("rev1")),
    { id: "rev1-draft", kind: "doc", name: "Self Draft", parentId: null },
    { snapshot: { x: 1 }, preview: "Self Draft" },
  );
  const selfSub = await execute(drivePublishOperations.request.id, {
    sourceFileId: revDraft.id, targetDriveId: policies.id,
  }, as("rev1")) as DrivePublishSubmission;
  await assert.rejects(requests.decide(as("rev1"), selfSub.requestId, "approve"), isError("forbidden"));
  await requests.decide(as("rev2"), selfSub.requestId, "decline", "Needs legal signoff");
  assert.equal((await execute(drivePublishOperations.get.id, { id: selfSub.id }, as("rev1")) as DrivePublishSubmission).status, "declined");
  assert.ok(publishedEvents.some((e) => e.type === teamDriveGovernanceEvents.publishDeclined.type && e.data.id === selfSub.id && e.data.status === "declined"));

  const cancelSub = await execute(drivePublishOperations.request.id, {
    sourceFileId: draft.id, targetDriveId: policies.id,
  }, as("alice")) as DrivePublishSubmission;
  await requests.cancel(as("alice"), cancelSub.requestId);
  assert.equal((await execute(drivePublishOperations.get.id, { id: cancelSub.id }, as("alice")) as DrivePublishSubmission).status, "cancelled");
  assert.ok(publishedEvents.some((e) => e.type === teamDriveGovernanceEvents.publishDeclined.type && e.data.id === cancelSub.id && e.data.status === "cancelled"));
});
