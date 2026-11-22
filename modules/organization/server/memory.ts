import { AsyncLocalStorage } from "node:async_hooks";
import type { Group, GroupAdministrator, GroupMember, Invitation, Member, Organization, OrganizationDomain } from "@open-workspace/core/organization";
import type { MembershipOf, OrganizationRepository } from "./repository.ts";

/*
 * The store of organizations kept in memory: a second implementation of the repository, for tests and for trying the
 * module without a database. It keeps the same contract as the databases' (testing.ts checks all of them). `people`
 * stands for the accounts module's users, whose names and addresses a member is shown with.
 */
type Person = { id: string; name: string; email?: string; picture?: string };

export function memoryOrganization(people: Person[] = [], now = Date.now()): OrganizationRepository {
  let state = {
    organizations: new Map<string, Organization & { createdBy: string }>([["default", { id: "default", name: "My organization", joinPolicy: "anyone", createdAt: now, createdBy: "system" }]]),
    members: new Map<string, Omit<Member, "name" | "email" | "picture"> & { workspace: string }>(),
    invitations: new Map<string, Invitation>(),
    domains: new Map<string, OrganizationDomain>(),
    groups: new Map<string, Omit<Group, "memberCount">>(),
    groupMembers: new Map<string, { workspace: string; group: string; kind: GroupMember["kind"]; id: string }>(),
    groupAdministrators: new Map<string, Omit<GroupAdministrator, "name" | "email"> & { workspace: string }>(),
    recent: new Map<string, { workspace: string; userId: string; kind: "person" | "group"; id: string; at: number }>(),
  };
  const key = (...parts: string[]) => parts.join("\u0000");
  const person = (id: string) => people.find((entry) => entry.id === id);
  const byName = (left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name, "en", { sensitivity: "base" });
  const member = (entry: Omit<Member, "name" | "email" | "picture"> & { workspace: string }): Member => {
    const who = person(entry.userId);
    const { workspace: _workspace, ...rest } = entry;
    return { ...rest, name: who?.name ?? entry.userId, ...(who?.email ? { email: who.email } : {}), ...(who?.picture ? { picture: who.picture } : {}) };
  };
  const organization = (id: string) => {
    const found = state.organizations.get(id);
    if (!found) return undefined;
    const { createdBy: _by, ...rest } = found;
    return structuredClone(rest);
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
  const store: OrganizationRepository = {
    organization: async (id) => organization(id),
    organizations: async () => [...state.organizations.values()].sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
      .map((entry) => ({ ...organization(entry.id)!, members: [...state.members.values()].filter((one) => one.workspace === entry.id && one.state === "active").length })),
    putOrganization: async (entry) => { state.organizations.set(entry.id, structuredClone(entry)); },
    setJoinPolicy: async (id, policy) => { const found = state.organizations.get(id); if (found) found.joinPolicy = policy; },
    rename: async (id, name) => { const found = state.organizations.get(id); if (found) found.name = name; },
    openOrganizations: async () => [...state.organizations.values()].filter((entry) => entry.joinPolicy === "anyone").map((entry) => entry.id),
    membershipsOf: async (userId) => [...state.members.values()].filter((entry) => entry.userId === userId)
      .sort((left, right) => left.joinedAt - right.joinedAt || left.workspace.localeCompare(right.workspace))
      .map((entry): MembershipOf => ({ workspace: entry.workspace, name: state.organizations.get(entry.workspace)?.name ?? entry.workspace, role: entry.role, state: entry.state })),
    member: async (workspace, userId) => {
      const found = state.members.get(key(workspace, userId));
      return found && member(found);
    },
    members: async (workspace) => [...state.members.values()].filter((entry) => entry.workspace === workspace).map(member).sort(byName),
    putMember: async (workspace, userId, role, memberState, source, joinedAt) => {
      const there = state.members.get(key(workspace, userId));
      state.members.set(key(workspace, userId), there ? { ...there, role, state: memberState } : { workspace, userId, role, state: memberState, source, joinedAt });
    },
    removeMember: async (workspace, userId) => {
      state.members.delete(key(workspace, userId));
      for (const [at, entry] of state.groupAdministrators) if (entry.workspace === workspace && entry.userId === userId) state.groupAdministrators.delete(at);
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
      .map((entry) => ({ ...structuredClone(entry), workspaceName: state.organizations.get(entry.workspace)?.name ?? entry.workspace, invitedByName: person(entry.invitedBy)?.name ?? entry.invitedBy })),
    putInvitation: async (entry) => { state.invitations.set(key(entry.workspace, entry.email.toLowerCase()), { ...structuredClone(entry), email: entry.email.toLowerCase() }); },
    removeInvitation: async (id) => {
      for (const [at, entry] of state.invitations) if (entry.id === id) state.invitations.delete(at);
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
    groups: async (workspace) => [...state.groups.values()].filter((entry) => entry.workspace === workspace)
      .map((entry) => ({ ...structuredClone(entry), memberCount: [...state.groupMembers.values()].filter((one) => one.group === entry.id).length })).sort(byName),
    group: async (workspace, id) => (await store.groups(workspace)).find((entry) => entry.id === id),
    putGroup: async (entry) => {
      const there = state.groups.get(entry.id);
      if (there && there.workspace !== entry.workspace) return;
      state.groups.set(entry.id, { ...structuredClone(entry), ...(there ? { createdAt: there.createdAt } : {}) });
    },
    removeGroup: async (workspace, id) => {
      if (state.groups.get(id)?.workspace !== workspace) return;
      state.groups.delete(id);
      for (const [at, entry] of state.groupMembers) if (entry.group === id) state.groupMembers.delete(at);
      for (const [at, entry] of state.groupAdministrators) if (entry.group === id) state.groupAdministrators.delete(at);
    },
    groupMembers: async (workspace, id) => [...state.groupMembers.values()].filter((entry) => entry.workspace === workspace && entry.group === id)
      .map((entry): GroupMember => {
        const name = entry.kind === "user" ? person(entry.id)?.name : state.groups.get(entry.id)?.name;
        const email = entry.kind === "user" ? person(entry.id)?.email : state.groups.get(entry.id)?.email;
        return { kind: entry.kind, id: entry.id, name: name ?? entry.id, ...(email ? { email } : {}) };
      })
      .sort((left, right) => (left.kind === right.kind ? 0 : left.kind === "user" ? -1 : 1) || byName(left, right)),
    addGroupMember: async (workspace, id, kind, memberId) => {
      if (state.groups.get(id)?.workspace !== workspace) return;
      state.groupMembers.set(key(id, kind, memberId), { workspace, group: id, kind, id: memberId });
    },
    removeGroupMember: async (workspace, id, kind, memberId) => {
      if (state.groupMembers.get(key(id, kind, memberId))?.workspace === workspace) state.groupMembers.delete(key(id, kind, memberId));
    },
    groupsOf: async (workspace, userId) => holding(workspace, "user", userId),
    groupsHolding: async (workspace, id) => holding(workspace, "group", id),
    groupAdministrators: async (workspace, id) => [...state.groupAdministrators.values()].filter((entry) => entry.workspace === workspace && entry.group === id)
      .map(({ workspace: _workspace, ...entry }): GroupAdministrator => {
        const who = person(entry.userId);
        return { ...entry, name: who?.name ?? entry.userId, ...(who?.email ? { email: who.email } : {}) };
      }).sort(byName),
    putGroupAdministrator: async (workspace, id, userId, grantedBy, grantedAt) => {
      if (state.groups.get(id)?.workspace !== workspace || state.groupAdministrators.has(key(id, userId))) return;
      state.groupAdministrators.set(key(id, userId), { workspace, group: id, userId, grantedBy, grantedAt });
    },
    removeGroupAdministrator: async (workspace, id, userId) => {
      if (state.groupAdministrators.get(key(id, userId))?.workspace === workspace) state.groupAdministrators.delete(key(id, userId));
    },
    touch: async (workspace, userId, others, at) => {
      for (const other of others) {
        if (other.kind === "person" && other.id === userId) continue;
        const there = state.recent.get(key(workspace, userId, other.kind, other.id));
        if (!there || there.at < at) state.recent.set(key(workspace, userId, other.kind, other.id), { workspace, userId, ...other, at });
      }
    },
    recent: async (workspace, userId, limit) => [...state.recent.values()].filter((entry) => entry.workspace === workspace && entry.userId === userId)
      .sort((left, right) => right.at - left.at || left.id.localeCompare(right.id)).slice(0, limit).map(({ kind, id, at }) => ({ kind, id, at })),
    administeredBy: async (userId) => [...state.groupAdministrators.values()].filter((entry) => entry.userId === userId)
      .map(({ workspace, group }) => ({ workspace, group })).sort((left, right) => left.workspace.localeCompare(right.workspace) || left.group.localeCompare(right.group)),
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
