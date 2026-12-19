import { AsyncLocalStorage } from "node:async_hooks";
import type { AdminRole, AdminRoleAssignment } from "@open-workspace/core/admin-roles";
import { isDescendantPath, rewriteSubtreePath, type AdminScope, type Department, type DepartmentHead, type DepartmentMember } from "@open-workspace/core/departments";
import type { DirectoryAttributeDefinition } from "@open-workspace/core/directory-admin";
import type { DynamicGroupRuleRecord, MemberCustomAttribute } from "@open-workspace/core/dynamic-groups";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { GroupPreference, GroupJoinRequest, GroupPost, GroupRole, GroupSettings, GroupTopic, TargetAudience } from "@open-workspace/core/groups";
import type { OrganizationRole, OrganizationRoleConflict, OrganizationRoleHolder } from "@open-workspace/core/org-roles";
import type { Group, GroupMember, Invitation, InvitationDestination, Member, Organization, OrganizationDomain } from "@open-workspace/core/organization";
import type { AppliedStarterPack } from "@open-workspace/core/starter-packs";
import type { TrustedDomain } from "@open-workspace/core/trusted-domains";
import { publicDestination } from "./repository.ts";
import type { AcceptedDestination, MemberDepartureSnapshot, MemberSnapshotRecord, MembershipOf, OrganizationRepository } from "./repository.ts";

/*
 * The store of organizations kept in memory: a second implementation of the repository, for tests and for trying the
 * module without a database. It keeps the same contract as the databases' (testing.ts checks all of them). `people`
 * stands for the accounts module's users, whose names and addresses a member is shown with.
 */
type Person = { id: string; name: string; email?: string; picture?: string; bio?: string };
type StoredMember = Omit<Member, "name" | "email" | "picture" | "bio"> & {
  workspace: string;
  snapshot?: MemberDepartureSnapshot;
};

export function memoryOrganization(people: Person[] = [], now = Date.now()): OrganizationRepository {
  let state = {
    organizations: new Map<string, Organization & { createdBy: string }>([["default", { id: "default", name: "My organization", joinPolicy: "anyone", createdAt: now, createdBy: "system" }]]),
    members: new Map<string, StoredMember>(),
    invitations: new Map<string, Invitation>(),
    destinations: new Map<string, InvitationDestination>(),
    arrivals: new Map<string, AcceptedDestination>(),
    domains: new Map<string, OrganizationDomain>(),
    trustedDomains: new Map<string, TrustedDomain & { workspace: string }>(),
    groups: new Map<string, Omit<Group, "memberCount" | "membershipLocked" | "membershipLockSettings">>(),
    groupMembers: new Map<string, { workspace: string; group: string; kind: GroupMember["kind"]; id: string; role: GroupRole; joinedAt?: number }>(),
    preferences: new Map<string, Map<string, GroupPreference>>(),
    groupSettings: new Map<string, GroupSettings>(),
    groupAvatars: new Map<string, string>(),
    groupTopics: new Map<string, Omit<GroupTopic, "authorName" | "authorEmail" | "assigneeName" | "postCount">>(),
    groupPosts: new Map<string, Omit<GroupPost, "authorName" | "authorEmail">>(),
    groupJoinRequests: new Map<string, Omit<GroupJoinRequest, "userName" | "userEmail">>(),
    targetAudiences: new Map<string, TargetAudience>(),
    departments: new Map<string, Omit<Department, "displayPath" | "heads" | "directMemberCount">>(),
    departmentMembers: new Map<string, { workspace: string; departmentId: string; memberId: string; isPrimary: boolean; addedAt: number }>(),
    organizationHeads: new Map<string, string[]>(),
    departmentHeads: new Map<string, { workspace: string; departmentId: string; memberId: string; sortOrder: number }>(),
    adminScopes: new Map<string, Omit<AdminScope, "principalName" | "principalEmail">>(),
    adminRoles: new Map<string, AdminRole>(),
    adminRoleAssignments: new Map<string, AdminRoleAssignment>(),
    orgRoles: new Map<string, OrganizationRole>(),
    orgRoleHolders: new Map<string, OrganizationRoleHolder>(),
    orgRoleConflicts: new Map<string, OrganizationRoleConflict>(),
    directoryAttributes: new Map<string, DirectoryAttributeDefinition>(),
    dynamicGroupRules: new Map<string, DynamicGroupRuleRecord>(),
    memberCustomAttributes: new Map<string, MemberCustomAttribute>(),
    starterPacks: new Map<string, AppliedStarterPack>(),
    /** Invitation links: the hash of a link's token, to its invitation's id. */
    links: new Map<string, string>(),
  };
  const key = (...parts: string[]) => parts.join("\u0000");
  const person = (id: string) => people.find((entry) => entry.id === id);
  const byName = (left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name, "en", { sensitivity: "base" });
  const memberSnapshot = (entry: StoredMember): MemberSnapshotRecord => {
    const who = person(entry.userId);
    const { workspace: _workspace, snapshot, ...rest } = entry;
    const erased = entry.erasedAt !== undefined;
    const departed = entry.state === "departed";
    if (erased) {
      return {
        userId: rest.userId,
        name: "",
        role: rest.role,
        state: rest.state,
        source: rest.source,
        joinedAt: rest.joinedAt,
        ...(rest.hiddenFromDirectory ? { hiddenFromDirectory: true } : {}),
        ...(rest.departedAt !== undefined ? { departedAt: rest.departedAt } : {}),
        ...(rest.departedBy ? { departedBy: rest.departedBy } : {}),
        erasedAt: rest.erasedAt,
        erased: true,
      };
    }
    const name = departed && snapshot ? snapshot.name : (who?.name ?? entry.userId);
    const email = departed && snapshot ? snapshot.email : who?.email;
    const picture = departed && snapshot ? snapshot.picture : who?.picture;
    const title = departed && snapshot ? snapshot.title : rest.title;
    return {
      ...rest,
      name,
      ...(email ? { email } : {}),
      ...(picture ? { picture } : {}),
      ...(!departed && who?.bio ? { bio: who.bio } : {}),
      ...(title ? { title } : {}),
      ...(departed && snapshot?.departmentPath ? { departmentPath: snapshot.departmentPath } : {}),
    };
  };
  const member = (entry: StoredMember): Member => {
    const { departmentPath: _deptPath, ...rest } = memberSnapshot(entry);
    return rest;
  };
  const organization = (id: string) => {
    const found = state.organizations.get(id);
    if (!found) return undefined;
    const { createdBy: _by, ...rest } = found;
    return structuredClone({ ...rest, groupMembers: rest.groupMembers ?? "organization" });
  };
  const holding = (workspace: string, kind: GroupMember["kind"], id: string) => {
    const found = new Set<string>();
    const queue = [...state.groupMembers.values()].filter((entry) => entry.workspace === workspace && entry.kind === kind && entry.id === id).map((entry) => entry.group);
    while (queue.length) {
      const next = queue.shift()!;
      if (found.has(next)) continue;
      found.add(next);
      for (const entry of state.groupMembers.values()) if (entry.workspace === workspace && entry.kind === "group" && entry.id === next) queue.push(entry.group);
    }
    return [...found].sort();
  };
  const hydrateAdminScope = (entry: Omit<AdminScope, "principalName" | "principalEmail">): AdminScope => {
    const principalName = entry.principalKind === "user" ? person(entry.principalId)?.name : state.groups.get(entry.principalId)?.name;
    const principalEmail = entry.principalKind === "user" ? person(entry.principalId)?.email : state.groups.get(entry.principalId)?.email;
    return {
      ...structuredClone(entry),
      ...(principalName ? { principalName } : {}),
      ...(principalEmail ? { principalEmail } : {}),
    };
  };
  const linked = (linkHash: string, at: number) => {
    const entry = [...state.invitations.values()].find((each) => each.id === state.links.get(linkHash) && each.expiresAt > at);
    return entry && { ...structuredClone(entry), workspaceName: state.organizations.get(entry.workspace)?.name ?? entry.workspace, invitedByName: person(entry.invitedBy)?.name ?? entry.invitedBy };
  };
  const store: OrganizationRepository = {
    organization: async (id) => organization(id),
    organizations: async () => [...state.organizations.values()].sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
      .map((entry) => ({ ...organization(entry.id)!, members: [...state.members.values()].filter((one) => one.workspace === entry.id && one.state === "active").length })),
    putOrganization: async (entry) => { state.organizations.set(entry.id, structuredClone(entry)); },
    setJoinPolicy: async (id, policy) => { const found = state.organizations.get(id); if (found) found.joinPolicy = policy; },
    setGroupMembers: async (id, visibility) => { const found = state.organizations.get(id); if (found) found.groupMembers = visibility; },
    rename: async (id, name) => { const found = state.organizations.get(id); if (found) found.name = name; },
    openOrganizations: async () => [...state.organizations.values()].filter((entry) => entry.joinPolicy === "anyone").map((entry) => entry.id),
    membershipsOf: async (userId) => [...state.members.values()].filter((entry) => entry.userId === userId)
      .sort((left, right) => left.joinedAt - right.joinedAt || left.workspace.localeCompare(right.workspace))
      .map((entry): MembershipOf => ({ workspace: entry.workspace, name: state.organizations.get(entry.workspace)?.name ?? entry.workspace, role: entry.role, state: entry.state })),
    member: async (workspace, userId) => {
      const found = state.members.get(key(workspace, userId));
      return found && member(found);
    },
    members: async (workspace, userIds) => {
      const entries = userIds ? [...new Set(userIds)].map((id) => state.members.get(key(workspace, id))) : [...state.members.values()];
      return entries.filter((entry) => entry !== undefined).filter((entry) => entry.workspace === workspace).map(member).sort(byName);
    },
    async memberPage(workspace, page, userIds) {
      const members = await store.members(workspace, userIds);
      const assignments = page.department ? await store.allMemberDepartments(workspace, userIds) : undefined;
      const term = page.query?.trim().toLowerCase();
      const offset = page.offset ?? 0;
      return members.filter(member => {
        if (member.state === "departed" || (page.activeOnly && member.state !== "active")) return false;
        if (term && ![member.name, member.email].some(value => value?.toLowerCase().includes(term))) return false;
        if (!page.department) return true;
        const assigned = assignments?.get(member.userId);
        return assigned?.primaryDepartmentId === page.department || assigned?.secondaryDepartmentIds.includes(page.department);
      }).slice(offset, page.limit ? offset + page.limit : undefined);
    },
    async reportIds(workspace, manager) {
      const children = new Map<string, string[]>();
      for (const person of state.members.values()) {
        if (person.workspace !== workspace || person.state !== "active" || !person.managerId) continue;
        const ids = children.get(person.managerId) ?? [];
        ids.push(person.userId);
        children.set(person.managerId, ids);
      }
      const visited = new Set([manager]);
      for (const id of visited) for (const child of children.get(id) ?? []) visited.add(child);
      visited.delete(manager);
      return [...visited];
    },
    activeRoles: async (workspace, userIds) => {
      const roles = [];
      for (const userId of new Set(userIds)) {
        const member = state.members.get(key(workspace, userId));
        if (member?.state === "active") roles.push({ userId, role: member.role });
      }
      return roles;
    },
    putMember: async (workspace, userId, role, memberState, source, joinedAt, destination) => {
      const there = state.members.get(key(workspace, userId));
      if (role === "guest" || memberState !== "active") {
        state.organizationHeads.set(workspace, (state.organizationHeads.get(workspace) ?? []).filter(id => id !== userId));
      }
      if (!there && destination) state.arrivals.set(key(workspace, userId), structuredClone(destination));
      state.members.set(key(workspace, userId), there ? { ...there, role, state: memberState } : { workspace, userId, role, state: memberState, source, joinedAt });
    },
    acceptedDestination: async (workspace, userId) => state.members.get(key(workspace, userId))?.state === "active"
      ? structuredClone(state.arrivals.get(key(workspace, userId))) : undefined,
    arrival: async (workspace, userId) => state.members.get(key(workspace, userId))?.state === "active"
      ? publicDestination(state.arrivals.get(key(workspace, userId))) : undefined,
    setReading: async (workspace, userId, reading) => {
      const there = state.members.get(key(workspace, userId));
      if (!there) return false;
      const { reading: _old, ...rest } = there;
      state.members.set(key(workspace, userId), reading ? { ...rest, reading } : rest);
      return true;
    },
    removeMember: async (workspace, userId) => {
      state.organizationHeads.set(workspace, (state.organizationHeads.get(workspace) ?? []).filter(id => id !== userId));
      state.members.delete(key(workspace, userId));
      state.arrivals.delete(key(workspace, userId));
      for (const entry of state.members.values()) {
        if (entry.workspace === workspace && entry.managerId === userId) delete entry.managerId;
      }
      for (const [at, scope] of state.adminScopes) if (scope.workspaceId === workspace && scope.principalKind === "user" && scope.principalId === userId) state.adminScopes.delete(at);
      for (const [at, assignment] of state.adminRoleAssignments) if (assignment.workspaceId === workspace && assignment.principalKind === "user" && assignment.principalId === userId) state.adminRoleAssignments.delete(at);
      for (const [at, entry] of state.groupMembers) if (entry.workspace === workspace && entry.kind === "user" && entry.id === userId) state.groupMembers.delete(at);
      for (const [at, holder] of state.orgRoleHolders) if (holder.workspaceId === workspace && holder.userId === userId) state.orgRoleHolders.delete(at);
      for (const [at, dm] of state.departmentMembers) if (dm.workspace === workspace && dm.memberId === userId) state.departmentMembers.delete(at);
      for (const [at, dh] of state.departmentHeads) if (dh.workspace === workspace && dh.memberId === userId) state.departmentHeads.delete(at);
      for (const [at, req] of state.groupJoinRequests) if (req.workspace === workspace && req.userId === userId) state.groupJoinRequests.delete(at);
    },
    offboardMember: async (workspace, userId, departedBy, departedAt, snapshot) => {
      const there = state.members.get(key(workspace, userId));
      if (!there || there.state === "departed") return false;
      state.organizationHeads.set(workspace, (state.organizationHeads.get(workspace) ?? []).filter(id => id !== userId));
      const { erasedAt: _erasedAt, erased: _erased, ...rest } = there;
      state.members.set(key(workspace, userId), {
        ...rest,
        state: "departed",
        departedAt,
        departedBy,
        snapshot: structuredClone(snapshot),
      });
      for (const entry of state.members.values()) {
        if (entry.workspace === workspace && entry.managerId === userId) delete entry.managerId;
      }
      for (const [at, scope] of state.adminScopes) if (scope.workspaceId === workspace && scope.principalKind === "user" && scope.principalId === userId) state.adminScopes.delete(at);
      for (const [at, assignment] of state.adminRoleAssignments) if (assignment.workspaceId === workspace && assignment.principalKind === "user" && assignment.principalId === userId) state.adminRoleAssignments.delete(at);
      for (const [at, entry] of state.groupMembers) if (entry.workspace === workspace && entry.kind === "user" && entry.id === userId) state.groupMembers.delete(at);
      for (const [at, holder] of state.orgRoleHolders) if (holder.workspaceId === workspace && holder.userId === userId) state.orgRoleHolders.delete(at);
      for (const [at, dm] of state.departmentMembers) if (dm.workspace === workspace && dm.memberId === userId) state.departmentMembers.delete(at);
      for (const [at, dh] of state.departmentHeads) if (dh.workspace === workspace && dh.memberId === userId) state.departmentHeads.delete(at);
      return true;
    },
    rehireMember: async (workspace, userId, role) => {
      const there = state.members.get(key(workspace, userId));
      if (!there || there.state !== "departed" || there.erasedAt !== undefined) return false;
      const { departedAt: _da, departedBy: _db, snapshot: _snap, ...rest } = there;
      state.members.set(key(workspace, userId), { ...rest, role, state: "active" });
      return true;
    },
    eraseDepartedMember: async (workspace, userId, erasedAt) => {
      const there = state.members.get(key(workspace, userId));
      if (!there || there.state !== "departed" || there.erasedAt !== undefined) return false;
      const { snapshot: _snap, reading: _r, title: _t, phone: _p, location: _l, employeeId: _e, costCenter: _c, customAttributes: _ca, ...rest } = there;
      state.members.set(key(workspace, userId), { ...rest, erasedAt, erased: true });
      for (const [at, attr] of state.memberCustomAttributes) if (attr.workspaceId === workspace && attr.userId === userId) state.memberCustomAttributes.delete(at);
      return true;
    },
    formerMembers: async (workspace, options) => {
      const limit = Math.max(1, Math.min(options?.limit ?? 50, 200));
      const offset = Math.max(0, options?.offset ?? 0);
      const q = options?.query?.trim().toLowerCase();
      const all = [...state.members.values()]
        .filter((entry) => entry.workspace === workspace && entry.state === "departed")
        .map(memberSnapshot)
        .filter((entry) => {
          if (!q) return true;
          if (entry.erased) return false;
          return (entry.name?.toLowerCase().includes(q) ?? false)
            || (entry.email?.toLowerCase().includes(q) ?? false)
            || (entry.title?.toLowerCase().includes(q) ?? false)
            || (entry.departmentPath?.toLowerCase().includes(q) ?? false);
        })
        .sort((left, right) => (right.departedAt ?? 0) - (left.departedAt ?? 0) || left.userId.localeCompare(right.userId));
      return { members: all.slice(offset, offset + limit), total: all.length };
    },
    memberSnapshots: async (workspace, userIds) => {
      if (!userIds.length) return [];
      const wanted = new Set(userIds);
      return [...state.members.values()]
        .filter((entry) => entry.workspace === workspace && wanted.has(entry.userId))
        .map(memberSnapshot)
        .sort(byName);
    },
    owners: async (workspace) => [...state.members.values()].filter((entry) => entry.workspace === workspace && entry.role === "owner" && entry.state === "active").length,
    invitations: async (workspace) => [...state.invitations.values()].filter((entry) => entry.workspace === workspace)
      .sort((left, right) => left.createdAt - right.createdAt).map((entry) => structuredClone(entry)),
    invitation: async (id) => {
      const found = [...state.invitations.values()].find((entry) => entry.id === id);
      return found && structuredClone(found);
    },
    invitationsFor: async (email, at) => [...state.invitations.values()].filter((entry) => entry.email === email.toLowerCase() && entry.expiresAt > at)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((entry) => ({ ...structuredClone(entry), destination: structuredClone(state.destinations.get(entry.id)), workspaceName: state.organizations.get(entry.workspace)?.name ?? entry.workspace, invitedByName: person(entry.invitedBy)?.name ?? entry.invitedBy })),
    putInvitation: async (entry, destination) => {
      // Renewing an invitation takes its link away: the new one gets its own.
      const there = state.invitations.get(key(entry.workspace, entry.email.toLowerCase()));
      if (there) state.destinations.delete(there.id);
      if (destination) state.destinations.set(entry.id, structuredClone(destination));
      for (const [hash, id] of state.links) if (id === there?.id) state.links.delete(hash);
      state.invitations.set(key(entry.workspace, entry.email.toLowerCase()), { ...structuredClone(entry), email: entry.email.toLowerCase() });
    },
    removeInvitation: async (id) => {
      state.destinations.delete(id);
      for (const [at, entry] of state.invitations) if (entry.id === id) state.invitations.delete(at);
    },
    setInvitationLink: async (id, linkHash) => { state.links.set(linkHash, id); },
    invitationByLink: async (linkHash, at) => linked(linkHash, at),
    // Found and removed without waiting in between, so a link is taken once.
    async takeInvitationByLink(linkHash, at) {
      const found = linked(linkHash, at);
      state.links.delete(linkHash);
      if (found) for (const [where, entry] of state.invitations) if (entry.id === found.id) state.invitations.delete(where);
      if (!found) return undefined;
      const destination = state.destinations.get(found.id);
      state.destinations.delete(found.id);
      return destination ? { ...found, destination: structuredClone(destination) } : found;
    },

    domains: async (workspace) => [...state.domains.values()].filter((entry) => entry.workspace === workspace).map((entry) => structuredClone(entry)),
    domain: async (name) => {
      const found = state.domains.get(name.toLowerCase());
      return found && structuredClone(found);
    },
    putDomain: async (entry) => {
      const name = entry.domain.toLowerCase();
      const there = state.domains.get(name);
      if (there && there.workspace !== entry.workspace) return;
      state.domains.set(name, { ...structuredClone(entry), domain: name, ...(there ? { addedAt: there.addedAt } : {}) });
    },
    removeDomain: async (name) => { state.domains.delete(name.toLowerCase()); },
    trustedDomains: async (workspace) => [...state.trustedDomains.values()]
      .filter((entry) => entry.workspace === workspace)
      .map(({ workspace: _w, ...rest }) => structuredClone(rest))
      .sort((left, right) => left.domain.localeCompare(right.domain)),
    trustedDomain: async (workspace, name) => {
      const found = state.trustedDomains.get(key(workspace, name.toLowerCase()));
      if (!found) return undefined;
      const { workspace: _w, ...rest } = found;
      return structuredClone(rest);
    },
    putTrustedDomain: async (workspace, entry) => {
      const name = entry.domain.toLowerCase();
      state.trustedDomains.set(key(workspace, name), { workspace, ...structuredClone(entry), domain: name });
    },
    removeTrustedDomain: async (workspace, name) => state.trustedDomains.delete(key(workspace, name.toLowerCase())),
    groups: async (workspace, groupIds) => (groupIds ? [...new Set(groupIds)].map((id) => state.groups.get(id)) : [...state.groups.values()])
      .filter((entry) => entry !== undefined).filter((entry) => entry.workspace === workspace)
      .map((entry) => {
        const dyn = state.dynamicGroupRules.get(entry.id);
        return {
          ...structuredClone(entry),
          memberCount: [...state.groupMembers.values()].filter((one) => one.group === entry.id).length,
          ...(dyn ? { ruleExpression: dyn.expression, lastEvaluatedAt: dyn.lastEvaluatedAt } : {}),
        };
      }).sort(byName),
    group: async (workspace, id) => (await store.groups(workspace, [id]))[0],
    groupByEmail: async (workspace, email) => {
      const target = email.trim().toLowerCase();
      return (await store.groups(workspace)).find((entry) => entry.email?.toLowerCase() === target);
    },
    putGroup: async (entry) => {
      const there = state.groups.get(entry.id);
      if (there && there.workspace !== entry.workspace) return;
      state.groups.set(entry.id, { ...structuredClone(entry), ...(there ? { createdAt: there.createdAt } : {}) });
    },
    removeGroup: async (workspace, id) => {
      if (state.groups.get(id)?.workspace !== workspace) return;
      state.groups.delete(id);
      state.dynamicGroupRules.delete(id);
      state.preferences.delete(key(workspace, id));
      state.groupAvatars.delete(key(workspace, id));
      state.groupSettings.delete(key(workspace, id));
      for (const [at, scope] of state.adminScopes) if (scope.workspaceId === workspace && scope.principalKind === "group" && scope.principalId === id) state.adminScopes.delete(at);
      for (const [at, assignment] of state.adminRoleAssignments) if (assignment.workspaceId === workspace && assignment.principalKind === "group" && assignment.principalId === id) state.adminRoleAssignments.delete(at);
      for (const [at, entry] of state.groupMembers) if (entry.group === id || (entry.workspace === workspace && entry.kind === "group" && entry.id === id)) state.groupMembers.delete(at);
      for (const [at, entry] of state.groupTopics) if (entry.workspace === workspace && entry.groupId === id) state.groupTopics.delete(at);
      for (const [at, entry] of state.groupPosts) if (entry.workspace === workspace && entry.groupId === id) state.groupPosts.delete(at);
      for (const [at, entry] of state.groupJoinRequests) if (entry.workspace === workspace && entry.groupId === id) state.groupJoinRequests.delete(at);
    },
    groupMembers: async (workspace, id) => [...state.groupMembers.values()].filter((entry) => entry.workspace === workspace && entry.group === id)
      .map((entry): GroupMember => {
        const name = entry.kind === "user" ? person(entry.id)?.name : state.groups.get(entry.id)?.name;
        const email = entry.kind === "user" ? person(entry.id)?.email : state.groups.get(entry.id)?.email;
        const role = entry.kind === "user" && entry.role !== "member" ? entry.role : undefined;
        return { kind: entry.kind, id: entry.id, name: name ?? entry.id, ...(email ? { email } : {}), ...(role ? { role } : {}) };
      })
      .sort((left, right) => (left.kind === right.kind ? 0 : left.kind === "user" ? -1 : 1) || byName(left, right)),
    addGroupMember: async (workspace, id, kind, memberId, role) => {
      if (state.groups.get(id)?.workspace !== workspace) return;
      const existing = state.groupMembers.get(key(id, kind, memberId));
      if (existing) {
        if (role !== undefined && kind === "user") state.groupMembers.set(key(id, kind, memberId), { ...existing, role });
        return;
      }
      state.groupMembers.set(key(id, kind, memberId), { workspace, group: id, kind, id: memberId, joinedAt: Date.now(), role: kind === "user" ? (role ?? "member") : "member" });
    },
    setGroupMemberRole: async (workspace, id, userId, role) => {
      const existing = state.groupMembers.get(key(id, "user", userId));
      if (!existing || existing.workspace !== workspace) return false;
      state.groupMembers.set(key(id, "user", userId), { ...existing, role });
      return true;
    },
    groupResponsibilities: async (workspace, userId, groupId) => {
      const others = new Set<string>();
      const duties = [];
      for (const entry of state.groupMembers.values()) {
        if (entry.workspace !== workspace || entry.kind !== "user" || groupId && groupId !== entry.group) continue;
        const { id, group, role } = entry;
        if (role !== "owner" && role !== "manager") continue;
        if (id === userId) {
          duties.push({ id: group, name: state.groups.get(group)!.name, role });
        } else if (role === "owner") {
          const member = state.members.get(key(workspace, id));
          if (member?.state === "active" && member.role !== "guest") others.add(group);
        }
      }
      return duties.sort(byName).map(duty => ({ ...duty, lastOwner: duty.role === "owner" && !others.has(duty.id) }));
    },
    groupMemberRole: async (workspace, id, userId) => {
      const existing = state.groupMembers.get(key(id, "user", userId));
      return existing && existing.workspace === workspace ? existing.role : undefined;
    },
    removeGroupMember: async (workspace, id, kind, memberId) => {
      if (state.groupMembers.get(key(id, kind, memberId))?.workspace === workspace) state.groupMembers.delete(key(id, kind, memberId));
    },
    setGroupUserMembers: async (workspace, id, userIds) => {
      if (state.groups.get(id)?.workspace !== workspace) return;
      const remaining = new Set(userIds);
      for (const [at, entry] of state.groupMembers) {
        if (entry.workspace !== workspace || entry.group !== id) continue;
        if (entry.kind !== "user" || !remaining.delete(entry.id)) state.groupMembers.delete(at);
      }
      for (const userId of remaining) {
        state.groupMembers.set(key(id, "user", userId), { workspace, group: id, kind: "user", id: userId, role: "member", joinedAt: Date.now() });
      }
    },
    allGroupMemberEdges: async (workspace) => [...state.groupMembers.values()]
      .filter((entry) => entry.workspace === workspace)
      .map((entry) => ({ groupId: entry.group, memberKind: entry.kind, memberId: entry.id })),
    dynamicGroupRules: async (workspace) => [...state.dynamicGroupRules.values()]
      .filter((entry) => entry.workspaceId === workspace)
      .sort((a, b) => a.updatedAt - b.updatedAt || a.groupId.localeCompare(b.groupId))
      .map((entry) => structuredClone(entry)),
    dynamicGroupRule: async (workspace, groupId) => {
      const found = state.dynamicGroupRules.get(groupId);
      return found && found.workspaceId === workspace ? structuredClone(found) : undefined;
    },
    putDynamicGroupRule: async (record) => {
      state.dynamicGroupRules.set(record.groupId, structuredClone(record));
      return structuredClone(record);
    },
    updateDynamicGroupEvaluation: async (workspace, groupId, memberCount, lastEvaluatedAt) => {
      const found = state.dynamicGroupRules.get(groupId);
      if (found && found.workspaceId === workspace) {
        state.dynamicGroupRules.set(groupId, { ...found, memberCount, lastEvaluatedAt });
      }
    },
    memberCustomAttributes: async (workspace, userId) => [...state.memberCustomAttributes.values()]
      .filter((entry) => entry.workspaceId === workspace && (userId === undefined || entry.userId === userId))
      .sort((a, b) => a.userId.localeCompare(b.userId) || a.key.localeCompare(b.key))
      .map((entry) => structuredClone(entry)),
    putMemberCustomAttribute: async (entry) => {
      state.memberCustomAttributes.set(key(entry.workspaceId, entry.userId, entry.key.toLowerCase()), structuredClone({ ...entry, key: entry.key.toLowerCase() }));
    },
    removeMemberCustomAttribute: async (workspace, userId, attrKey) => state.memberCustomAttributes.delete(key(workspace, userId, attrKey.toLowerCase())),
    groupsOf: async (workspace, userId) => holding(workspace, "user", userId),
    groupsHolding: async (workspace, id) => holding(workspace, "group", id),
    groupPreferences: async (workspace, group) => structuredClone(state.preferences.get(key(workspace, group)) ?? new Map()),
    putGroupPreference: async (workspace, group, user, preference) => {
      const at = key(workspace, group);
      const prefs = state.preferences.get(at) ?? new Map();
      prefs.set(user, structuredClone(preference));
      state.preferences.set(at, prefs);
    },
    groupJoinedAt: async (workspace, group, user) => {
      const member = state.groupMembers.get(key(group, "user", user));
      return member?.workspace === workspace ? member.joinedAt : undefined;
    },
    groupAvatars: async (workspace, ids) => {
      const result = new Map<string, string>();
      for (const id of ids) {
        const avatar = state.groupAvatars.get(key(workspace, id));
        if (avatar) result.set(id, avatar);
      }
      return result;
    },
    setGroupAvatar: async (workspace, id, png) => {
      if (state.groups.get(id)?.workspace !== workspace) return;
      if (png) state.groupAvatars.set(key(workspace, id), png);
      else state.groupAvatars.delete(key(workspace, id));
    },
    groupSettings: async (workspace, groupId) => {
      const found = state.groupSettings.get(key(workspace, groupId));
      return found && structuredClone(found);
    },
    allGroupSettings: async (workspace) => {
      const out = new Map<string, GroupSettings>();
      for (const entry of state.groupSettings.values()) {
        if (entry.workspace === workspace) out.set(entry.groupId, structuredClone(entry));
      }
      return out;
    },
    putGroupSettings: async (entry) => {
      state.groupSettings.set(key(entry.workspace, entry.groupId), structuredClone(entry));
    },
    groupTopics: async (workspace, groupId) => [...state.groupTopics.values()]
      .filter((entry) => entry.workspace === workspace && entry.groupId === groupId)
      .sort((a, b) => b.lastPostAt - a.lastPostAt || a.id.localeCompare(b.id))
      .map((entry): GroupTopic => {
        const author = person(entry.authorId);
        const assignee = entry.assigneeId ? person(entry.assigneeId) : undefined;
        const postCount = [...state.groupPosts.values()].filter((p) => p.workspace === workspace && p.topicId === entry.id && p.moderationState === "approved").length;
        return {
          ...structuredClone(entry),
          authorName: author?.name ?? entry.authorId,
          ...(author?.email ? { authorEmail: author.email } : {}),
          ...(assignee?.name ? { assigneeName: assignee.name } : {}),
          postCount,
        };
      }),
    groupTopic: async (workspace, groupId, topicId) => {
      const entry = state.groupTopics.get(topicId);
      if (!entry || entry.workspace !== workspace || entry.groupId !== groupId) return undefined;
      const author = person(entry.authorId);
      const assignee = entry.assigneeId ? person(entry.assigneeId) : undefined;
      const postCount = [...state.groupPosts.values()].filter((p) => p.workspace === workspace && p.topicId === entry.id && p.moderationState === "approved").length;
      return {
        ...structuredClone(entry),
        authorName: author?.name ?? entry.authorId,
        ...(author?.email ? { authorEmail: author.email } : {}),
        ...(assignee?.name ? { assigneeName: assignee.name } : {}),
        postCount,
      };
    },
    putGroupTopic: async (entry) => {
      const existing = state.groupTopics.get(entry.id);
      if (existing && existing.workspace !== entry.workspace) return;
      state.groupTopics.set(entry.id, structuredClone(entry));
    },
    groupPosts: async (workspace, groupId, topicId) => [...state.groupPosts.values()]
      .filter((entry) => entry.workspace === workspace && entry.groupId === groupId && entry.topicId === topicId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((entry): GroupPost => {
        const author = person(entry.authorId);
        return { ...structuredClone(entry), authorName: author?.name ?? entry.authorId, ...(author?.email ? { authorEmail: author.email } : {}) };
      }),
    groupPost: async (workspace, groupId, postId) => {
      const entry = state.groupPosts.get(postId);
      if (!entry || entry.workspace !== workspace || entry.groupId !== groupId) return undefined;
      const author = person(entry.authorId);
      return { ...structuredClone(entry), authorName: author?.name ?? entry.authorId, ...(author?.email ? { authorEmail: author.email } : {}) };
    },
    putGroupPost: async (entry) => {
      const existing = state.groupPosts.get(entry.id);
      if (existing && existing.workspace !== entry.workspace) return;
      state.groupPosts.set(entry.id, structuredClone(entry));
    },
    hasApprovedGroupPost: async (workspace, groupId, userId) =>
      [...state.groupPosts.values()].some((p) => p.workspace === workspace && p.groupId === groupId && p.authorId === userId && p.moderationState === "approved"),
    groupJoinRequests: async (workspace, groupId, filterState) => [...state.groupJoinRequests.values()]
      .filter((entry) => entry.workspace === workspace && entry.groupId === groupId && (!filterState || entry.state === filterState))
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map((entry): GroupJoinRequest => {
        const who = person(entry.userId);
        return { ...structuredClone(entry), userName: who?.name ?? entry.userId, ...(who?.email ? { userEmail: who.email } : {}) };
      }),
    groupJoinRequest: async (workspace, groupId, requestId) => {
      const entry = state.groupJoinRequests.get(requestId);
      if (!entry || entry.workspace !== workspace || entry.groupId !== groupId) return undefined;
      const who = person(entry.userId);
      return { ...structuredClone(entry), userName: who?.name ?? entry.userId, ...(who?.email ? { userEmail: who.email } : {}) };
    },
    pendingGroupJoinRequestFor: async (workspace, groupId, userId) => {
      const entry = [...state.groupJoinRequests.values()].find((r) => r.workspace === workspace && r.groupId === groupId && r.userId === userId && r.state === "pending");
      if (!entry) return undefined;
      const who = person(entry.userId);
      return { ...structuredClone(entry), userName: who?.name ?? entry.userId, ...(who?.email ? { userEmail: who.email } : {}) };
    },
    putGroupJoinRequest: async (entry) => {
      const existing = state.groupJoinRequests.get(entry.id);
      if (existing && existing.workspace !== entry.workspace) return;
      state.groupJoinRequests.set(entry.id, structuredClone(entry));
    },
    targetAudiences: async (workspace) => [...state.targetAudiences.values()]
      .filter((entry) => entry.workspace === workspace)
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || byName(a, b) || a.id.localeCompare(b.id))
      .map((entry) => structuredClone(entry)),
    targetAudience: async (workspace, id) => {
      const entry = state.targetAudiences.get(id);
      return entry && entry.workspace === workspace ? structuredClone(entry) : undefined;
    },
    putTargetAudience: async (entry) => {
      const existing = state.targetAudiences.get(entry.id);
      if (existing && existing.workspace !== entry.workspace) return;
      state.targetAudiences.set(entry.id, structuredClone(entry));
    },
    removeTargetAudience: async (workspace, id) => {
      const existing = state.targetAudiences.get(id);
      if (!existing || existing.workspace !== workspace) return false;
      return state.targetAudiences.delete(id);
    },
    departments: async (workspace, options) => {
      const includeArchived = options?.includeArchived === true;
      return [...state.departments.values()]
        .filter((entry) => entry.workspaceId === workspace && (includeArchived || entry.state === "active"))
        .sort((left, right) => left.path.length - right.path.length || left.sortOrder - right.sortOrder || byName(left, right) || left.id.localeCompare(right.id))
        .map((entry) => ({
          ...structuredClone(entry),
          directMemberCount: [...state.departmentMembers.values()].filter((dm) => dm.workspace === workspace && dm.departmentId === entry.id).length,
        }));
    },
    department: async (workspace, id) => {
      const found = state.departments.get(id);
      if (!found || found.workspaceId !== workspace) return undefined;
      return {
        ...structuredClone(found),
        directMemberCount: [...state.departmentMembers.values()].filter((dm) => dm.workspace === workspace && dm.departmentId === id).length,
      };
    },
    departmentSubtree: async (workspace, path) => [...state.departments.values()]
      .filter((entry) => entry.workspaceId === workspace && isDescendantPath(entry.path, path))
      .sort((left, right) => left.path.length - right.path.length || left.sortOrder - right.sortOrder || byName(left, right) || left.id.localeCompare(right.id))
      .map((entry) => structuredClone(entry)),
    createDepartment: async (entry) => {
      state.departments.set(entry.id, structuredClone(entry));
    },
    updateDepartment: async (workspace, id, fields) => {
      const found = state.departments.get(id);
      if (!found || found.workspaceId !== workspace) return;
      const next = { ...found, name: fields.name, sortOrder: fields.sortOrder, state: fields.state, updatedAt: fields.updatedAt, version: fields.version };
      if (fields.code === undefined) delete next.code;
      else next.code = fields.code;
      state.departments.set(id, next);
    },
    setDepartmentChatSpace: async (workspace, id, chatSpaceId, includeDescendants, updatedAt, version) => {
      const found = state.departments.get(id);
      if (!found || found.workspaceId !== workspace) return;
      const next = { ...found, chatSpaceId, updatedAt, version };
      if (chatSpaceId) next.chatSpaceIncludeDescendants = includeDescendants;
      else delete next.chatSpaceIncludeDescendants;
      state.departments.set(id, next);
    },
    moveDepartmentSubtree: async (workspace, id, newParentId, newSortOrder, oldPath, newPath, now) => {
      const affected = [...state.departments.values()]
        .filter((entry) => entry.workspaceId === workspace && isDescendantPath(entry.path, oldPath))
        .sort((left, right) => left.path.length - right.path.length || left.id.localeCompare(right.id));
      for (const entry of affected) {
        const nextPath = rewriteSubtreePath(entry.path, oldPath, newPath);
        state.departments.set(entry.id, {
          ...entry,
          ...(entry.id === id ? { parentId: newParentId, sortOrder: newSortOrder } : {}),
          path: nextPath,
          updatedAt: now,
          version: entry.version + 1,
        });
      }
      return affected.map((entry) => entry.id);
    },
    organizationHeads: async workspace => [...(state.organizationHeads.get(workspace) ?? [])],
    setOrganizationHeads: async (workspace, ids) => { state.organizationHeads.set(workspace, [...ids]); },
    departmentHeads: async (workspace, departmentId) => [...state.departmentHeads.values()]
      .filter((entry) => entry.workspace === workspace && (departmentId === undefined || entry.departmentId === departmentId))
      .sort((left, right) => left.departmentId.localeCompare(right.departmentId) || left.sortOrder - right.sortOrder || left.memberId.localeCompare(right.memberId))
      .map((entry): DepartmentHead => {
        const who = person(entry.memberId);
        return {
          departmentId: entry.departmentId, memberId: entry.memberId, sortOrder: entry.sortOrder,
          name: who?.name ?? entry.memberId, ...(who?.email ? { email: who.email } : {}), ...(who?.picture ? { picture: who.picture } : {}),
        };
      }),
    setDepartmentHeads: async (workspace, departmentId, memberIds) => {
      for (const [at, entry] of state.departmentHeads) {
        if (entry.workspace === workspace && entry.departmentId === departmentId) state.departmentHeads.delete(at);
      }
      memberIds.forEach((memberId, index) => {
        state.departmentHeads.set(key(departmentId, memberId), { workspace, departmentId, memberId, sortOrder: index });
      });
    },
    departmentMemberCount: async (workspace, departmentId) =>
      [...state.departmentMembers.values()].filter((entry) => entry.workspace === workspace && entry.departmentId === departmentId).length,
    departmentMembers: async (workspace, departmentId, includeDescendants) => {
      const target = state.departments.get(departmentId);
      if (!target || target.workspaceId !== workspace) return [];
      const matchingDepartments = new Map<string, Omit<Department, "displayPath" | "heads" | "directMemberCount">>();
      for (const dept of state.departments.values()) {
        if (dept.workspaceId !== workspace) continue;
        if (includeDescendants ? isDescendantPath(dept.path, target.path) : dept.id === departmentId) {
          matchingDepartments.set(dept.id, dept);
        }
      }
      const rows = [...state.departmentMembers.values()]
        .filter((entry) => entry.workspace === workspace && matchingDepartments.has(entry.departmentId))
        .map((entry) => {
          const dept = matchingDepartments.get(entry.departmentId)!;
          const m = state.members.get(key(workspace, entry.memberId));
          const who = person(entry.memberId);
          return {
            pathLen: dept.path.length,
            row: {
              departmentId: entry.departmentId,
              departmentName: dept.name,
              memberId: entry.memberId,
              isPrimary: entry.isPrimary,
              addedAt: entry.addedAt,
              name: who?.name ?? entry.memberId,
              ...(who?.email ? { email: who.email } : {}),
              ...(who?.picture ? { picture: who.picture } : {}),
              ...(m?.title ? { title: m.title } : {}),
              ...(m?.managerId ? { managerId: m.managerId } : {}),
              ...(m?.employeeId ? { employeeId: m.employeeId } : {}),
              ...(m?.costCenter ? { costCenter: m.costCenter } : {}),
            } as DepartmentMember,
          };
        })
        .sort((left, right) => (left.row.isPrimary === right.row.isPrimary ? 0 : left.row.isPrimary ? -1 : 1)
          || left.pathLen - right.pathLen || byName(left.row, right.row) || left.row.memberId.localeCompare(right.row.memberId));
      if (!includeDescendants) return rows.map((entry) => entry.row);
      const seen = new Set<string>();
      const deduped: DepartmentMember[] = [];
      for (const { row } of rows) {
        if (seen.has(row.memberId)) continue;
        seen.add(row.memberId);
        deduped.push(row);
      }
      return deduped;
    },
    memberDepartments: async (workspace, userId) => {
      let primaryDepartmentId: string | null = null;
      const secondaryDepartmentIds: string[] = [];
      for (const entry of [...state.departmentMembers.values()].filter((dm) => dm.workspace === workspace && dm.memberId === userId).sort((a, b) => a.addedAt - b.addedAt || a.departmentId.localeCompare(b.departmentId))) {
        if (entry.isPrimary) primaryDepartmentId = entry.departmentId;
        else secondaryDepartmentIds.push(entry.departmentId);
      }
      return { primaryDepartmentId, secondaryDepartmentIds };
    },
    allMemberDepartments: async (workspace, userIds) => {
      const filter = userIds ? new Set(userIds) : undefined;
      const map = new Map<string, { primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }>();
      for (const entry of [...state.departmentMembers.values()].filter((dm) => dm.workspace === workspace && (!filter || filter.has(dm.memberId))).sort((a, b) => a.addedAt - b.addedAt || a.departmentId.localeCompare(b.departmentId))) {
        let bucket = map.get(entry.memberId);
        if (!bucket) { bucket = { primaryDepartmentId: null, secondaryDepartmentIds: [] }; map.set(entry.memberId, bucket); }
        if (entry.isPrimary) bucket.primaryDepartmentId = entry.departmentId;
        else bucket.secondaryDepartmentIds.push(entry.departmentId);
      }
      return map;
    },
    setMemberDepartments: async (workspace, userId, primaryDepartmentId, secondaryDepartmentIds, at) => {
      for (const [atKey, entry] of state.departmentMembers) {
        if (entry.workspace === workspace && entry.memberId === userId) state.departmentMembers.delete(atKey);
      }
      if (primaryDepartmentId !== null) {
        state.departmentMembers.set(key(primaryDepartmentId, userId), { workspace, departmentId: primaryDepartmentId, memberId: userId, isPrimary: true, addedAt: at });
        for (const deptId of secondaryDepartmentIds) {
          state.departmentMembers.set(key(deptId, userId), { workspace, departmentId: deptId, memberId: userId, isPrimary: false, addedAt: at });
        }
      }
    },
    updateMemberProfile: async (workspace, userId, profile) => {
      const there = state.members.get(key(workspace, userId));
      if (!there) return false;
      const next = { ...there };
      if ("title" in profile) { if (profile.title) next.title = profile.title; else delete next.title; }
      if ("managerId" in profile) { if (profile.managerId) next.managerId = profile.managerId; else delete next.managerId; }
      if ("employeeId" in profile) { if (profile.employeeId) next.employeeId = profile.employeeId; else delete next.employeeId; }
      if ("costCenter" in profile) { if (profile.costCenter) next.costCenter = profile.costCenter; else delete next.costCenter; }
      if ("employeeType" in profile) { if (profile.employeeType) next.employeeType = profile.employeeType; else delete next.employeeType; }
      state.members.set(key(workspace, userId), next);
      return true;
    },
    updateDirectoryProfile: async (workspace, userId, profile) => {
      const there = state.members.get(key(workspace, userId));
      if (!there) return false;
      const next = { ...there };
      if ("phone" in profile) { if (profile.phone) next.phone = profile.phone; else delete next.phone; }
      if ("location" in profile) { if (profile.location) next.location = profile.location; else delete next.location; }
      if ("hiddenFromDirectory" in profile) {
        if (profile.hiddenFromDirectory) next.hiddenFromDirectory = true;
        else delete next.hiddenFromDirectory;
      }
      if ("customAttributes" in profile) {
        if (profile.customAttributes && Object.keys(profile.customAttributes).length > 0) {
          next.customAttributes = structuredClone(profile.customAttributes);
        } else {
          delete next.customAttributes;
        }
      }
      state.members.set(key(workspace, userId), next);
      return true;
    },
    directoryAttributes: async (workspace) => [...state.directoryAttributes.values()]
      .filter((entry) => entry.workspaceId === workspace)
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((entry) => structuredClone(entry)),
    directoryAttribute: async (workspace, attrKey) => {
      const found = state.directoryAttributes.get(key(workspace, attrKey));
      return found ? structuredClone(found) : undefined;
    },
    putDirectoryAttribute: async (attribute) => {
      state.directoryAttributes.set(key(attribute.workspaceId, attribute.key), structuredClone(attribute));
    },
    removeDirectoryAttribute: async (workspace, attrKey) => state.directoryAttributes.delete(key(workspace, attrKey)),
    adminScopes: async (workspace) => [...state.adminScopes.values()]
      .filter((entry) => entry.workspaceId === workspace)
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
      .map(hydrateAdminScope),
    adminScope: async (workspace, id) => {
      const found = state.adminScopes.get(id);
      return found && found.workspaceId === workspace ? hydrateAdminScope(found) : undefined;
    },
    putAdminScope: async (entry) => {
      const existing = state.adminScopes.get(entry.id);
      if (existing && existing.workspaceId !== entry.workspaceId) return;
      state.adminScopes.set(entry.id, structuredClone(entry));
    },
    removeAdminScope: async (workspace, id) => {
      const existing = state.adminScopes.get(id);
      if (!existing || existing.workspaceId !== workspace) return false;
      return state.adminScopes.delete(id);
    },
    adminRoles: async (workspace) => [...state.adminRoles.values()]
      .filter((entry) => entry.workspaceId === workspace)
      .sort((a, b) => byName(a, b) || a.id.localeCompare(b.id))
      .map((entry) => structuredClone(entry)),
    adminRole: async (workspace, id) => {
      const found = state.adminRoles.get(id);
      return found && found.workspaceId === workspace ? structuredClone(found) : undefined;
    },
    createAdminRole: async (role) => {
      state.adminRoles.set(role.id, structuredClone(role));
      return structuredClone(role);
    },
    updateAdminRole: async (role, expectedVersion) => {
      const existing = state.adminRoles.get(role.id);
      if (!existing || existing.workspaceId !== role.workspaceId || (expectedVersion !== undefined && existing.version !== expectedVersion)) {
        throw new WorkspaceError("conflict", "That admin role was changed by someone else. Read it again and retry.");
      }
      state.adminRoles.set(role.id, structuredClone(role));
      return structuredClone(role);
    },
    deleteAdminRole: async (workspace, id) => {
      const existing = state.adminRoles.get(id);
      if (!existing || existing.workspaceId !== workspace) return { deleted: false, revokedAssignments: 0 };
      let revokedAssignments = 0;
      for (const [aid, assignment] of state.adminRoleAssignments) {
        if (assignment.workspaceId === workspace && assignment.roleId === id) {
          state.adminRoleAssignments.delete(aid);
          revokedAssignments++;
        }
      }
      state.adminRoles.delete(id);
      return { deleted: true, revokedAssignments };
    },
    adminRoleAssignments: async (workspace) => [...state.adminRoleAssignments.values()]
      .filter((entry) => entry.workspaceId === workspace)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((entry) => {
        const principalName = entry.principalKind === "user" ? person(entry.principalId)?.name : state.groups.get(entry.principalId)?.name;
        const principalEmail = entry.principalKind === "user" ? person(entry.principalId)?.email : state.groups.get(entry.principalId)?.email;
        return { ...structuredClone(entry), ...(principalName ? { principalName } : {}), ...(principalEmail ? { principalEmail } : {}) };
      }),
    adminRoleAssignment: async (workspace, id) => {
      const entry = state.adminRoleAssignments.get(id);
      if (!entry || entry.workspaceId !== workspace) return undefined;
      const principalName = entry.principalKind === "user" ? person(entry.principalId)?.name : state.groups.get(entry.principalId)?.name;
      const principalEmail = entry.principalKind === "user" ? person(entry.principalId)?.email : state.groups.get(entry.principalId)?.email;
      return { ...structuredClone(entry), ...(principalName ? { principalName } : {}), ...(principalEmail ? { principalEmail } : {}) };
    },
    saveAdminRoleAssignment: async (entry, expectedVersion) => {
      const existing = state.adminRoleAssignments.get(entry.id);
      if (expectedVersion !== undefined && (!existing || existing.workspaceId !== entry.workspaceId || existing.version !== expectedVersion)) {
        throw new WorkspaceError("conflict", "That admin role assignment was changed by someone else. Read it again and retry.");
      }
      state.adminRoleAssignments.set(entry.id, structuredClone(entry));
      if (entry.privilegesOverride === undefined) {
        const legacy = state.adminScopes.get(entry.id);
        if (legacy && legacy.workspaceId === entry.workspaceId) state.adminScopes.delete(entry.id);
      }
      return structuredClone(entry);
    },
    deleteAdminRoleAssignment: async (workspace, id) => {
      const existing = state.adminRoleAssignments.get(id);
      const legacy = state.adminScopes.get(id);
      if (legacy && legacy.workspaceId === workspace) state.adminScopes.delete(id);
      if (!existing || existing.workspaceId !== workspace) return false;
      return state.adminRoleAssignments.delete(id);
    },
    orgRoles: async (workspace) => [...state.orgRoles.values()]
      .filter((entry) => entry.workspaceId === workspace)
      .sort((a, b) => byName(a, b) || a.id.localeCompare(b.id))
      .map((entry) => ({
        ...structuredClone(entry),
        holderCount: [...state.orgRoleHolders.values()].filter((h) => h.workspaceId === workspace && h.roleId === entry.id).length,
      })),
    orgRole: async (workspace, id) => {
      const entry = state.orgRoles.get(id);
      if (!entry || entry.workspaceId !== workspace) return undefined;
      return {
        ...structuredClone(entry),
        holderCount: [...state.orgRoleHolders.values()].filter((h) => h.workspaceId === workspace && h.roleId === entry.id).length,
      };
    },
    orgRoleByName: async (workspace, name) => {
      const needle = name.toLowerCase();
      const entry = [...state.orgRoles.values()].find((r) => r.workspaceId === workspace && r.name.toLowerCase() === needle);
      if (!entry) return undefined;
      return {
        ...structuredClone(entry),
        holderCount: [...state.orgRoleHolders.values()].filter((h) => h.workspaceId === workspace && h.roleId === entry.id).length,
      };
    },
    createOrgRole: async (role) => {
      state.orgRoles.set(role.id, structuredClone(role));
      return { ...structuredClone(role), holderCount: 0 };
    },
    updateOrgRole: async (role, expectedVersion) => {
      const existing = state.orgRoles.get(role.id);
      if (!existing || existing.workspaceId !== role.workspaceId || (expectedVersion !== undefined && existing.version !== expectedVersion)) {
        throw new WorkspaceError("conflict", "That organization role was changed by someone else. Read it again and retry.");
      }
      state.orgRoles.set(role.id, structuredClone(role));
      return {
        ...structuredClone(role),
        holderCount: [...state.orgRoleHolders.values()].filter((h) => h.workspaceId === role.workspaceId && h.roleId === role.id).length,
      };
    },
    deleteOrgRole: async (workspace, id) => {
      const existing = state.orgRoles.get(id);
      if (!existing || existing.workspaceId !== workspace) return false;
      state.orgRoles.delete(id);
      for (const [hid, holder] of state.orgRoleHolders) {
        if (holder.workspaceId === workspace && holder.roleId === id) state.orgRoleHolders.delete(hid);
      }
      for (const [cid, conflict] of state.orgRoleConflicts) {
        if (conflict.workspaceId === workspace && (conflict.roleAId === id || conflict.roleBId === id)) state.orgRoleConflicts.delete(cid);
      }
      return true;
    },
    async activeOrgRoleIds(workspace, userId) {
      const member = state.members.get(key(workspace, userId));
      if (!member || member.state !== "active" || member.role === "guest") return [];
      const ids = new Set<string>();
      for (const holder of state.orgRoleHolders.values()) {
        if (holder.workspaceId !== workspace || holder.userId !== userId) continue;
        if (holder.departmentId !== null) {
          const dept = state.departments.get(holder.departmentId);
          if (dept?.workspaceId !== workspace || dept.state !== "active") continue;
        }
        ids.add(holder.roleId);
      }
      return [...ids].sort();
    },
    orgRoleHolders: async (workspace, filter) => [...state.orgRoleHolders.values()]
      .filter((h) => h.workspaceId === workspace
        && (filter?.roleId === undefined || h.roleId === filter.roleId)
        && (filter?.departmentId === undefined || h.departmentId === filter.departmentId)
        && (filter?.userId === undefined || h.userId === filter.userId))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((h) => {
        const r = state.orgRoles.get(h.roleId);
        const d = h.departmentId ? state.departments.get(h.departmentId) : undefined;
        const u = person(h.userId);
        return {
          ...structuredClone(h),
          ...(r?.name ? { roleName: r.name } : {}),
          ...(d?.name ? { departmentName: d.name } : {}),
          ...(u?.name ? { userName: u.name } : {}),
          ...(u?.email ? { userEmail: u.email } : {}),
        };
      }),
    orgRoleHolder: async (workspace, id) => {
      const h = state.orgRoleHolders.get(id);
      if (!h || h.workspaceId !== workspace) return undefined;
      const r = state.orgRoles.get(h.roleId);
      const d = h.departmentId ? state.departments.get(h.departmentId) : undefined;
      const u = person(h.userId);
      return {
        ...structuredClone(h),
        ...(r?.name ? { roleName: r.name } : {}),
        ...(d?.name ? { departmentName: d.name } : {}),
        ...(u?.name ? { userName: u.name } : {}),
        ...(u?.email ? { userEmail: u.email } : {}),
      };
    },
    putOrgRoleHolder: async (holder) => {
      const existing = [...state.orgRoleHolders.values()].find((h) =>
        h.workspaceId === holder.workspaceId && h.roleId === holder.roleId && h.departmentId === holder.departmentId && h.userId === holder.userId);
      const saved: OrganizationRoleHolder = existing
        ? { ...existing, scope: holder.scope, updatedAt: holder.updatedAt }
        : { ...holder };
      state.orgRoleHolders.set(saved.id, structuredClone(saved));
      const r = state.orgRoles.get(saved.roleId);
      const d = saved.departmentId ? state.departments.get(saved.departmentId) : undefined;
      const u = person(saved.userId);
      return {
        ...structuredClone(saved),
        ...(r?.name ? { roleName: r.name } : {}),
        ...(d?.name ? { departmentName: d.name } : {}),
        ...(u?.name ? { userName: u.name } : {}),
        ...(u?.email ? { userEmail: u.email } : {}),
      };
    },
    removeOrgRoleHolder: async (workspace, id) => {
      const existing = state.orgRoleHolders.get(id);
      if (!existing || existing.workspaceId !== workspace) return false;
      return state.orgRoleHolders.delete(id);
    },
    orgRoleConflicts: async (workspace) => [...state.orgRoleConflicts.values()]
      .filter((c) => c.workspaceId === workspace)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((c) => ({
        ...structuredClone(c),
        ...(state.orgRoles.get(c.roleAId)?.name ? { roleAName: state.orgRoles.get(c.roleAId)!.name } : {}),
        ...(state.orgRoles.get(c.roleBId)?.name ? { roleBName: state.orgRoles.get(c.roleBId)!.name } : {}),
      })),
    orgRoleConflict: async (workspace, id) => {
      const c = state.orgRoleConflicts.get(id);
      if (!c || c.workspaceId !== workspace) return undefined;
      return {
        ...structuredClone(c),
        ...(state.orgRoles.get(c.roleAId)?.name ? { roleAName: state.orgRoles.get(c.roleAId)!.name } : {}),
        ...(state.orgRoles.get(c.roleBId)?.name ? { roleBName: state.orgRoles.get(c.roleBId)!.name } : {}),
      };
    },
    putOrgRoleConflict: async (conflict) => {
      const [roleAId, roleBId] = conflict.roleAId < conflict.roleBId ? [conflict.roleAId, conflict.roleBId] : [conflict.roleBId, conflict.roleAId];
      const existing = [...state.orgRoleConflicts.values()].find((c) => c.workspaceId === conflict.workspaceId && c.roleAId === roleAId && c.roleBId === roleBId);
      const saved: OrganizationRoleConflict = existing
        ? { ...existing, reason: conflict.reason }
        : { ...conflict, roleAId, roleBId };
      state.orgRoleConflicts.set(saved.id, structuredClone(saved));
      return {
        ...structuredClone(saved),
        ...(state.orgRoles.get(roleAId)?.name ? { roleAName: state.orgRoles.get(roleAId)!.name } : {}),
        ...(state.orgRoles.get(roleBId)?.name ? { roleBName: state.orgRoles.get(roleBId)!.name } : {}),
      };
    },
    removeOrgRoleConflict: async (workspace, id) => {
      const existing = state.orgRoleConflicts.get(id);
      if (!existing || existing.workspaceId !== workspace) return false;
      return state.orgRoleConflicts.delete(id);
    },
    starterPacks: async (workspace) => [...state.starterPacks.values()]
      .filter((entry) => entry.workspace === workspace)
      .sort((a, b) => a.appliedAt - b.appliedAt || a.packId.localeCompare(b.packId))
      .map((entry) => structuredClone(entry)),
    starterPack: async (workspace, packId) => {
      const entry = state.starterPacks.get(key(workspace, packId));
      return entry ? structuredClone(entry) : undefined;
    },
    putStarterPack: async (entry) => {
      state.starterPacks.set(key(entry.workspace, entry.packId), structuredClone(entry));
    },
    // All or nothing: what the change stored is put back when it fails.
    async atomically(change) {
      const before = structuredClone(state);
      try {
        return await transacting.run(true, () => change(store));
      } catch (error) {
        state = before;
        throw error;
      }
    },
  };
  // As the databases do, the repository refuses to be used beside the one `atomically` hands over, which would be
  // outside the transaction there.
  const transacting = new AsyncLocalStorage<boolean>();
  return Object.fromEntries(Object.entries(store).map(([name, method]) => [name, (...args: unknown[]) => transacting.getStore()
    ? Promise.reject(new Error("Inside `atomically`, use the repository it hands over."))
    : (method as (...args: unknown[]) => unknown)(...args)])) as unknown as OrganizationRepository;
}
