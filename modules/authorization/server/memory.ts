import type { Part } from "@open-workspace/core/parts";
import type { AccessRepository, GrantRow, ProtectionRow, SettingRow } from "./repository.ts";
import { sameSubject, subjectKey } from "./repository.ts";

/* Grants and settings in memory: the repository's second implementation, for tests. */
export function memoryAccess(): AccessRepository {
  let state = { grants: [] as (GrantRow & { workspace: string })[], settings: [] as (SettingRow & { workspace: string })[], protections: [] as (ProtectionRow & { workspace: string })[], parts: [] as (Part & { workspace: string })[] };
  const copy = <T>(value: T): T => structuredClone(value);
  const strip = <T extends { workspace: string }>({ workspace: _workspace, ...rest }: T) => rest;
  const store: AccessRepository = {
    async grants(workspace, type, resources) {
      return state.grants.filter((grant) => grant.workspace === workspace && grant.type === type && resources.includes(grant.resource))
        .sort((left, right) => left.grantedAt - right.grantedAt || subjectKey(left.subject).localeCompare(subjectKey(right.subject))).map((grant) => copy(strip(grant)));
    },
    async grantedKinds(workspace, type, kinds) {
      return kinds.filter(kind => state.grants.some(grant =>
        grant.workspace === workspace && grant.type === type && grant.subject.kind === kind));
    },
    async granted(workspace, type, subjects) {
      return [...new Set(state.grants.filter((grant) => grant.workspace === workspace && grant.type === type && subjects.some((subject) => sameSubject(subject, grant.subject)))
        .map((grant) => grant.resource))].sort();
    },
    async grantsOf(workspace, subject) {
      return state.grants.filter((grant) => grant.workspace === workspace && sameSubject(subject, grant.subject))
        .sort((left, right) => left.type.localeCompare(right.type) || left.resource.localeCompare(right.resource)).map((grant) => copy(strip(grant)));
    },
    async putGrant(workspace, grant) {
      const there = state.grants.find((entry) => entry.workspace === workspace && entry.type === grant.type && entry.resource === grant.resource && sameSubject(entry.subject, grant.subject));
      if (there) Object.assign(there, { role: grant.role, grantedBy: grant.grantedBy, grantedAt: grant.grantedAt });
      else state.grants.push({ ...copy(grant), workspace });
    },
    async removeGrant(workspace, type, resource, subject) {
      state.grants = state.grants.filter((entry) => !(entry.workspace === workspace && entry.type === type && entry.resource === resource && sameSubject(entry.subject, subject)));
    },
    async settings(workspace, type, resources) {
      return state.settings.filter((setting) => setting.workspace === workspace && setting.type === type && resources.includes(setting.resource))
        .sort((left, right) => left.resource.localeCompare(right.resource) || left.key.localeCompare(right.key)).map((setting) => copy(strip(setting)));
    },
    async putSetting(workspace, setting, expectedVersion) {
      const there = state.settings.find((entry) => entry.workspace === workspace && entry.type === setting.type && entry.resource === setting.resource && entry.key === setting.key);
      if ((there?.version ?? 0) !== expectedVersion) return false;
      // What an administrator put there, and a lock, are the new row's alone: a change that names neither clears them.
      const { byAdministrator: _by, lock: _lock, ...plain } = there ?? {} as Partial<typeof there & object>;
      if (there) state.settings[state.settings.indexOf(there)] = { ...plain, ...copy(setting), workspace, version: there.version + 1 } as typeof there;
      else state.settings.push({ ...copy(setting), workspace, version: 1 });
      return true;
    },
    async forget(workspace, type, resources) {
      const gone = (entry: { workspace: string; type: string; resource: string }) => entry.workspace === workspace && entry.type === type && resources.includes(entry.resource);
      state.grants = state.grants.filter((entry) => !gone(entry));
      state.settings = state.settings.filter((entry) => !gone(entry));
    },
    async protections(workspace, type, resources) {
      return state.protections.filter((entry) => entry.workspace === workspace && (!type || entry.type === type) && (!resources || resources.includes(entry.id)))
        .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id)).map((entry) => copy(strip(entry)));
    },
    async putProtection(workspace, place) {
      state.protections = [...state.protections.filter((entry) => !(entry.workspace === workspace && entry.type === place.type && entry.id === place.id)), { ...copy(place), workspace }];
    },
    async removeProtection(workspace, type, resource) {
      const before = state.protections.length;
      state.protections = state.protections.filter((entry) => !(entry.workspace === workspace && entry.type === type && entry.id === resource));
      return state.protections.length < before;
    },
    async parts(workspace, type, ids) {
      return state.parts.filter((part) => part.workspace === workspace && part.type === type && ids.includes(part.id))
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map((part) => copy(strip(part)));
    },
    async partsUnder(workspace, type, parents) {
      return state.parts.filter((part) => part.workspace === workspace && part.type === type && parents.includes(part.parent))
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map((part) => copy(strip(part)));
    },
    async putPart(workspace, part, expectedVersion) {
      const there = state.parts.find((entry) => entry.workspace === workspace && entry.type === part.type && entry.id === part.id);
      if ((there?.version ?? 0) !== expectedVersion) return false;
      const kept = { ...copy(part), workspace, version: expectedVersion + 1 };
      if (part.removedAt === undefined) delete kept.removedAt;
      if (part.detail === undefined) delete kept.detail;
      state.parts = [...state.parts.filter((entry) => entry !== there), kept];
      return true;
    },
    async forgetParts(workspace, type, ids) {
      state.parts = state.parts.filter((part) => !(part.workspace === workspace && part.type === type && ids.includes(part.id)));
    },
    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
