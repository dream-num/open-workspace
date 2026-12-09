import {
  fromDirectoryEntry, type AddressBookCard, type AddressBookEntry, type DirectoryBrowseFilter, type DirectoryBrowseResult,
} from "@open-workspace/core/address-book";
import type { ExecutionContext } from "@open-workspace/core/context";
import { ancestorIdsOf, formatDepartmentPath } from "@open-workspace/core/departments";
import { DEFAULT_DIRECTORY_VISIBLE_FIELDS, directorySettingKeys, type DirectoryAdminSettings } from "@open-workspace/core/directory-admin";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Group, Member } from "@open-workspace/core/organization";
import type { GroupCardMember } from "@open-workspace/core/people";
import { contentLanguage, indexText, searchQuery } from "@open-workspace/intl/search";
import { intlTextProvider } from "@open-workspace/intl/text";
import type { AddressBookDirectoryPort } from "@open-workspace/server-core/address-book";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { activeAdminScopesFor, coveredDepartmentIds, isOrgAdmin } from "./admin-scopes.ts";
import { visibleDepartmentIdsFor } from "./departments.ts";
import { groupSight, peopleDirectory, type DirectorySources } from "./people.ts";
import type { OrganizationRepository } from "./repository.ts";

/*
 * Visibility-enforced organization directory port for BP50 (CNT-001, CNT-004, CNT-007):
 *
 * - Strictly enforces BP51 `organization.directoryVisibility` (`everyone`, `own_and_descendants`,
 *   `selected_departments`) on browsable directory members, department filters, department groups,
 *   PersonCard metadata, group card members, agent cards, and email-to-member resolution.
 * - Strictly enforces BP25 group `discoverable` visibility (non-discoverable groups are visible
 *   only to org admins and members of that group, including inside person `.groups` and nested
 *   group `.members`).
 * - Strictly enforces guest isolation (guests find only people they share a place with, never
 *   groups, agents or departments).
 */

const fold = (value: string) => value.trim().normalize("NFKC").toLowerCase();

export function createAddressBookDirectory(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  sources: DirectorySources;
}): AddressBookDirectoryPort {
  const { repository, configuration, sources } = options;
  const dir = peopleDirectory(repository, sources);
  const sightOfGroups = groupSight(repository);

  async function loadDirectoryRules(workspace: string): Promise<DirectoryAdminSettings | undefined> {
    if (sources.directorySettings) {
      return await sources.directorySettings(workspace).catch(() => undefined);
    }
    if (!configuration) return undefined;
    const at = { organization: workspace };
    const [rawSharing, rawExternal, rawVisible] = await Promise.all([
      configuration.value<string | boolean>(directorySettingKeys.sharing, at).catch(() => undefined),
      configuration.value<string>(directorySettingKeys.externalSharing, at).catch(() => undefined),
      configuration.value<string[]>(directorySettingKeys.visibleFields, at).catch(() => undefined),
    ]);
    const sharing = rawSharing === "disabled" || rawSharing === false ? "disabled" : "enabled";
    const externalSharing = rawExternal === "none" || rawExternal === "all_contacts" ? rawExternal : "organization_users";
    const visibleFields = Array.isArray(rawVisible) ? rawVisible : [...DEFAULT_DIRECTORY_VISIBLE_FIELDS];
    return {
      workspace,
      sharing,
      externalSharing,
      directoryVisibility: "everyone",
      directoryVisibleDepartments: [],
      visibleFields: visibleFields as DirectoryAdminSettings["visibleFields"],
      editableFields: [],
      groupMembers: "organization",
      customAttributes: [],
    };
  }

  /** Whether BP38 `hiddenFromDirectory` hides `member` from `context` (admins and self always see). */
  const memberHiddenFrom = (member: Member, context: ExecutionContext): boolean =>
    !isOrgAdmin(context) && member.userId !== context.actor.id && Boolean(member.hiddenFromDirectory);

  async function visibleDepartmentIds(context: ExecutionContext): Promise<Set<string> | undefined> {
    if (context.role === "guest" || !context.role) return new Set();
    const allDepts = await repository.departments(context.workspace, { includeArchived: true });
    return visibleDepartmentIdsFor(repository, configuration, context, allDepts);
  }

  async function memberDepartmentScopes(context: ExecutionContext): Promise<Set<string>> {
    if (context.role === "guest" || !context.role || context.actor.kind === "system") return new Set();
    const [allDepts, mine, scopes] = await Promise.all([
      repository.departments(context.workspace, { includeArchived: true }),
      repository.memberDepartments(context.workspace, context.actor.id),
      activeAdminScopesFor(repository, context.workspace, context.actor.id),
    ]);
    const visibleDepts = await visibleDepartmentIdsFor(repository, configuration, context, allDepts);
    const byId = new Map(allDepts.map(d => [d.id, d]));
    const allowed = new Set<string>();
    const addWithAncestors = (deptId: string | null) => {
      if (!deptId) return;
      const dept = byId.get(deptId);
      if (!dept || dept.state !== "active") return;
      for (const id of ancestorIdsOf(dept.path)) {
        if (!visibleDepts || visibleDepts.has(id)) allowed.add(id);
      }
    };
    addWithAncestors(mine.primaryDepartmentId);
    for (const sec of mine.secondaryDepartmentIds) addWithAncestors(sec);
    for (const id of coveredDepartmentIds(scopes, allDepts)) {
      if (!visibleDepts || visibleDepts.has(id)) allowed.add(id);
    }
    return allowed;
  }

  /** Groups visible to `context` under BOTH BP51 department visibility AND BP25 `discoverable` rules. */
  async function visibleGroupsFor(
    context: ExecutionContext,
    visibleDepts: Set<string> | undefined,
  ): Promise<Group[]> {
    if (context.role === "guest" || !context.role || context.actor.kind === "system") return [];
    const orgAdmin = isOrgAdmin(context);
    const [allGroups, myGroupIds] = await Promise.all([
      repository.groups(context.workspace),
      orgAdmin ? Promise.resolve([] as string[]) : repository.groupsOf(context.workspace, context.actor.id),
    ]);
    const mySet = new Set(myGroupIds);
    const result: Group[] = [];
    for (const group of allGroups) {
      if (group.kind === "department" && group.departmentId && visibleDepts && !visibleDepts.has(group.departmentId)) {
        continue;
      }
      if (!orgAdmin && !mySet.has(group.id)) {
        const settings = await repository.groupSettings(context.workspace, group.id);
        if (settings && settings.discoverable === false) continue;
      }
      result.push(group);
    }
    return result;
  }

  function buildDepartmentPaths(
    allDepts: Awaited<ReturnType<OrganizationRepository["departments"]>>,
    visibleDepts: Set<string> | undefined,
  ) {
    const byId = new Map(allDepts.map(d => [d.id, d]));
    const displayPaths = new Map<string, string>();
    const visibleList: { id: string; name: string; displayPath: string }[] = [];
    for (const d of allDepts) {
      if (d.state !== "active") continue;
      if (visibleDepts && !visibleDepts.has(d.id)) continue;
      const names = ancestorIdsOf(d.path)
        .filter(id => !visibleDepts || visibleDepts.has(id))
        .map(id => byId.get(id)?.name ?? id);
      const displayPath = formatDepartmentPath(names);
      displayPaths.set(d.id, displayPath);
      visibleList.push({ id: d.id, name: d.name, displayPath });
    }
    visibleList.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
    return { displayPaths, visibleList };
  }

  function memberVisibleUnder(
    userId: string,
    actorId: string,
    visibleDepts: Set<string> | undefined,
    memberDepts: Map<string, { primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }>,
  ): boolean {
    if (visibleDepts === undefined) return true;
    if (userId === actorId) return true;
    const dm = memberDepts.get(userId);
    if (!dm) return false;
    return (dm.primaryDepartmentId !== null && visibleDepts.has(dm.primaryDepartmentId))
      || dm.secondaryDepartmentIds.some(d => visibleDepts.has(d));
  }

  function memberToEntry(
    member: Member,
    memberDepts: Map<string, { primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }>,
    displayPaths: Map<string, string>,
    visibility?: { fullView: boolean; visibleFields?: Set<string> },
  ): AddressBookEntry {
    const showTitle = !visibility || visibility.fullView || !visibility.visibleFields || visibility.visibleFields.has("title");
    const showDepartment = !visibility || visibility.fullView || !visibility.visibleFields || visibility.visibleFields.has("department");
    const primaryDeptId = memberDepts.get(member.userId)?.primaryDepartmentId ?? undefined;
    const visibleDeptPath = primaryDeptId ? displayPaths.get(primaryDeptId) : undefined;
    return {
      kind: "person",
      source: "directory",
      id: member.userId,
      name: member.name,
      ...(member.email ? { email: member.email } : {}),
      ...(member.picture ? { picture: member.picture } : {}),
      ...(member.reading ? { reading: member.reading } : {}),
      ...(member.title && showTitle ? { title: member.title } : {}),
      ...(primaryDeptId && visibleDeptPath && showDepartment ? { departmentId: primaryDeptId, departmentPath: visibleDeptPath } : {}),
      ...(member.role === "guest" ? { guest: true as const } : {}),
      rank: "directory",
    };
  }

  function matchesQuery(entry: AddressBookEntry, query: string, locale: string): boolean {
    const phrase = query.trim();
    if (!phrase) return true;
    const direct = fold(phrase);
    const values = [entry.name, entry.reading ?? "", entry.email ?? "", entry.title ?? "", entry.departmentPath ?? ""].filter(Boolean);
    if (values.some(v => fold(v).includes(direct))) return true;
    const q = searchQuery(phrase);
    return Boolean(q.match(values.map(v => indexText("dir", v, contentLanguage(v, locale)))));
  }

  async function browse(context: ExecutionContext, filter: DirectoryBrowseFilter): Promise<DirectoryBrowseResult> {
    if (context.role === "guest" || !context.role) {
      throw new WorkspaceError("forbidden", "Guests do not browse the organization directory.");
    }
    const orgAdmin = isOrgAdmin(context);
    const rules = await loadDirectoryRules(context.workspace);
    if (!orgAdmin && rules?.sharing === "disabled") {
      return {
        entries: [],
        departments: [],
        groups: [],
        directoryRestricted: true,
      };
    }
    const visibleFields = rules ? new Set<string>(rules.visibleFields) : undefined;
    const locale = context.localization?.uiLocale ?? "en-US";
    const [allDepts, allMembers, allMemberDepts] = await Promise.all([
      repository.departments(context.workspace, { includeArchived: true }),
      repository.members(context.workspace),
      repository.allMemberDepartments(context.workspace),
    ]);
    const visibleDepts = await visibleDepartmentIdsFor(repository, configuration, context, allDepts);
    const directoryRestricted = visibleDepts !== undefined;
    const { displayPaths, visibleList: departments } = buildDepartmentPaths(allDepts, visibleDepts);
    const groups = await visibleGroupsFor(context, visibleDepts);

    if (filter.departmentId) {
      const dept = allDepts.find(d => d.id === filter.departmentId && d.state === "active");
      if (!dept || (visibleDepts && !visibleDepts.has(dept.id))) {
        throw new WorkspaceError("not_found", "Department not found.");
      }
    }

    let groupMemberUserIds: Set<string> | undefined;
    if (filter.groupId) {
      const targetGroup = groups.find(g => g.id === filter.groupId);
      if (!targetGroup) throw new WorkspaceError("not_found", "Group not found.");
      const sees = await sightOfGroups(context);
      if (!await sees.members(targetGroup.id)) {
        throw new WorkspaceError("forbidden", "You do not have permission to view members of this group.");
      }
      groupMemberUserIds = new Set<string>();
      const visited = new Set<string>();
      const queue = [targetGroup.id];
      while (queue.length) {
        const gid = queue.shift()!;
        if (visited.has(gid)) continue;
        visited.add(gid);
        for (const m of await repository.groupMembers(context.workspace, gid)) {
          if (m.kind === "user") groupMemberUserIds.add(m.id);
          else if (m.kind === "group" && !visited.has(m.id)) queue.push(m.id);
        }
      }
    }

    let deptFilterSet: Set<string> | undefined;
    if (filter.departmentId) {
      const root = allDepts.find(d => d.id === filter.departmentId)!;
      const includeDescendants = filter.includeDescendants ?? true;
      deptFilterSet = new Set(
        allDepts
          .filter(d => d.state === "active"
            && (includeDescendants ? (d.path === root.path || d.path.startsWith(root.path + "/")) : d.id === root.id)
            && (!visibleDepts || visibleDepts.has(d.id)))
          .map(d => d.id),
      );
    }

    const active = allMembers.filter(m => m.state === "active" && m.role !== "guest");
    const entries: AddressBookEntry[] = [];
    for (const member of active) {
      if (memberHiddenFrom(member, context)) continue;
      if (!memberVisibleUnder(member.userId, context.actor.id, visibleDepts, allMemberDepts)) continue;
      if (deptFilterSet) {
        const dm = allMemberDepts.get(member.userId);
        const inTarget = dm && ((dm.primaryDepartmentId !== null && deptFilterSet.has(dm.primaryDepartmentId))
          || dm.secondaryDepartmentIds.some(id => deptFilterSet!.has(id)));
        if (!inTarget) continue;
      }
      if (groupMemberUserIds && !groupMemberUserIds.has(member.userId)) continue;
      const entry = memberToEntry(member, allMemberDepts, displayPaths, {
        fullView: orgAdmin || member.userId === context.actor.id,
        visibleFields,
      });
      if (filter.query && !matchesQuery(entry, filter.query, locale)) continue;
      entries.push(entry);
    }

    const collator = intlTextProvider.collator(locale, { usage: "sort", sensitivity: "base" });
    entries.sort((a, b) => collator.compare(a.name, b.name) || a.id.localeCompare(b.id));

    const limit = Math.min(Math.max(1, filter.limit ?? 50), 100);
    const offset = filter.after ? entries.findIndex(e => e.id === filter.after) + 1 : 0;
    if (filter.after && !offset) throw new WorkspaceError("invalid_input", "This page cursor is no longer in your search.");
    const page = entries.slice(offset, offset + limit);

    return {
      entries: page,
      departments,
      groups: groups.map(g => ({ id: g.id, name: g.name, ...(g.email ? { email: g.email } : {}), memberCount: g.memberCount })),
      directoryRestricted,
      ...(offset + page.length < entries.length ? { next: page.at(-1)!.id } : {}),
    };
  }

  async function search(context: ExecutionContext, input: {
    query?: string;
    includePeople?: boolean;
    includeGroups?: boolean;
    includeAgents?: boolean;
    among?: string[];
    recent?: string[];
    limit?: number;
  }): Promise<{ entries: AddressBookEntry[]; more: boolean }> {
    const locale = context.localization?.uiLocale ?? "en-US";
    const query = (input.query ?? "").trim();
    const limit = Math.min(Math.max(1, input.limit ?? 20), 50);
    const isGuest = context.role === "guest" || !context.role || context.actor.kind === "system";

    if (isGuest) {
      if (!input.includePeople) return { entries: [], more: false };
      const res = await dir.search({ query, kinds: ["person"], among: input.among, recent: input.recent, limit }, context);
      return { entries: res.results.map(fromDirectoryEntry), more: res.more };
    }

    const orgAdmin = isOrgAdmin(context);
    const rules = await loadDirectoryRules(context.workspace);
    if (!orgAdmin && rules?.sharing === "disabled") {
      return { entries: [], more: false };
    }
    const visibleFields = rules ? new Set<string>(rules.visibleFields) : undefined;

    const among = new Set(input.among ?? []);
    const recent = new Map((input.recent ?? []).map((id, idx) => [id, idx] as const));
    const [allDepts, allMembers, allMemberDepts] = await Promise.all([
      repository.departments(context.workspace, { includeArchived: true }),
      input.includePeople || input.includeAgents ? repository.members(context.workspace) : Promise.resolve([] as Member[]),
      input.includePeople || input.includeAgents ? repository.allMemberDepartments(context.workspace) : Promise.resolve(new Map()),
    ]);
    const visibleDepts = await visibleDepartmentIdsFor(repository, configuration, context, allDepts);
    const { displayPaths } = buildDepartmentPaths(allDepts, visibleDepts);
    const hiddenMemberIds = new Set(allMembers.filter(m => memberHiddenFrom(m, context)).map(m => m.userId));

    const results: AddressBookEntry[] = [];
    if (input.includePeople) {
      for (const member of allMembers) {
        if (member.state !== "active") continue;
        if (memberHiddenFrom(member, context)) continue;
        if (member.role !== "guest" && !memberVisibleUnder(member.userId, context.actor.id, visibleDepts, allMemberDepts)) continue;
        const entry = memberToEntry(member, allMemberDepts, displayPaths, {
          fullView: orgAdmin || member.userId === context.actor.id,
          visibleFields,
        });
        if (!matchesQuery(entry, query, locale)) continue;
        const rank = among.has(entry.id) ? "place" : recent.has(entry.id) ? "recent" : "directory";
        results.push({ ...entry, rank });
      }
    }

    if (input.includeGroups) {
      const visibleGroups = await visibleGroupsFor(context, visibleDepts);
      for (const group of visibleGroups) {
        const entry: AddressBookEntry = {
          kind: "group",
          source: "group",
          id: group.id,
          name: group.name,
          ...(group.email ? { email: group.email } : {}),
          memberCount: group.memberCount,
          rank: "directory",
        };
        if (matchesQuery(entry, query, locale)) results.push(entry);
      }
    }

    if (input.includeAgents) {
      const agentSearch = await dir.search({ query, kinds: ["agent"], limit }, context);
      for (const entry of agentSearch.results) {
        if (entry.of && hiddenMemberIds.has(entry.of)) continue;
        if (entry.of && !memberVisibleUnder(entry.of, context.actor.id, visibleDepts, allMemberDepts)) continue;
        results.push(fromDirectoryEntry(entry));
      }
    }

    const collator = intlTextProvider.collator(locale, { usage: "sort", sensitivity: "base" });
    results.sort((a, b) => {
      const aRank = a.rank === "place" ? 0 : a.rank === "recent" ? 1 : 2;
      const bRank = b.rank === "place" ? 0 : b.rank === "recent" ? 1 : 2;
      if (aRank !== bRank) return aRank - bRank;
      return collator.compare(a.name, b.name) || a.id.localeCompare(b.id);
    });
    return { entries: results.slice(0, limit), more: results.length > limit };
  }

  function filterGroupCardMembers(
    members: GroupCardMember[],
    actorId: string,
    visibleDepts: Set<string> | undefined,
    memberDepts: Map<string, { primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }> | undefined,
    allowedGroupIds: Set<string>,
  ): GroupCardMember[] {
    const out: GroupCardMember[] = [];
    for (const m of members) {
      if (m.kind === "person") {
        if (visibleDepts !== undefined && memberDepts && !memberVisibleUnder(m.id, actorId, visibleDepts, memberDepts)) {
          continue;
        }
        out.push(m);
      } else if (m.kind === "group") {
        if (!allowedGroupIds.has(m.id)) continue;
        const inner = m.members
          ? filterGroupCardMembers(m.members, actorId, visibleDepts, memberDepts, allowedGroupIds)
          : undefined;
        out.push({
          ...m,
          ...(inner && inner.length ? { members: inner } : {}),
        });
      }
    }
    return out;
  }

  async function cards(context: ExecutionContext, ids: string[]): Promise<AddressBookCard[]> {
    if (!ids.length) return [];
    const { people } = await dir.get({ ids }, context);
    const isGuest = context.role === "guest" || !context.role || context.actor.kind === "system";
    const orgAdmin = isOrgAdmin(context);
    const rules = isGuest ? undefined : await loadDirectoryRules(context.workspace);
    const sharingDisabled = !isGuest && !orgAdmin && rules?.sharing === "disabled";
    const visibleDepts = isGuest || sharingDisabled ? new Set<string>() : await visibleDepartmentIds(context);
    const allowedGroupIds = isGuest || sharingDisabled
      ? new Set<string>()
      : new Set((await visibleGroupsFor(context, visibleDepts)).map(g => g.id));
    const memberDepts = !isGuest && !sharingDisabled && visibleDepts !== undefined
      ? await repository.allMemberDepartments(context.workspace)
      : undefined;

    const out: AddressBookCard[] = [];
    for (const card of people) {
      if (card.kind === "group") {
        if (!allowedGroupIds.has(card.id)) continue;
        const filteredMembers = card.members
          ? filterGroupCardMembers(card.members, context.actor.id, visibleDepts, memberDepts, allowedGroupIds)
          : undefined;
        out.push({
          ...card,
          ...(filteredMembers !== undefined ? { members: filteredMembers } : {}),
          source: "group",
        });
        continue;
      }
      if (card.kind === "agent") {
        if (isGuest) continue;
        if (visibleDepts !== undefined && memberDepts && card.of && card.ofState !== "departed" && card.ofState !== "erased" && !memberVisibleUnder(card.of, context.actor.id, visibleDepts, memberDepts)) {
          continue;
        }
        out.push({ ...card, source: "agent" });
        continue;
      }
      // Person card: enforce directoryVisibility for active members and strip non-discoverable / hidden groups.
      if (!isGuest && visibleDepts !== undefined && memberDepts && card.memberState !== "departed" && card.memberState !== "erased") {
        if (!memberVisibleUnder(card.id, context.actor.id, visibleDepts, memberDepts)) continue;
      }
      const visibleGroups = card.groups ? card.groups.filter(g => allowedGroupIds.has(g.id)) : undefined;
      out.push({
        ...card,
        ...(visibleGroups !== undefined ? { groups: visibleGroups } : {}),
        source: "directory",
      });
    }
    return out;
  }

  async function membersByEmail(context: ExecutionContext, emails: string[]) {
    const wanted = new Set(emails.map(fold).filter(Boolean));
    const result = new Map<string, { userId: string; name: string; email: string }>();
    if (!wanted.size || context.role === "guest" || !context.role || context.actor.kind === "system") return result;
    const orgAdmin = isOrgAdmin(context);
    const rules = await loadDirectoryRules(context.workspace);
    if (!orgAdmin && rules?.sharing === "disabled") return result;
    const [all, visibleDepts] = await Promise.all([
      repository.members(context.workspace),
      visibleDepartmentIds(context),
    ]);
    const memberDepts = visibleDepts !== undefined
      ? await repository.allMemberDepartments(context.workspace)
      : undefined;
    for (const m of all) {
      if (m.state !== "active" || m.role === "guest" || !m.email) continue;
      if (memberHiddenFrom(m, context)) continue;
      if (visibleDepts !== undefined && memberDepts && !memberVisibleUnder(m.userId, context.actor.id, visibleDepts, memberDepts)) {
        continue;
      }
      const key = fold(m.email);
      if (wanted.has(key) && !result.has(key)) {
        result.set(key, { userId: m.userId, name: m.name, email: m.email });
      }
    }
    return result;
  }

  async function membersById(workspace: string, userIds: string[]) {
    const result = new Map<string, { userId: string; name: string; email?: string }>();
    if (!userIds.length) return result;
    const members = await repository.members(workspace, userIds);
    for (const m of members) {
      if (m.state !== "active") continue;
      result.set(m.userId, { userId: m.userId, name: m.name, ...(m.email ? { email: m.email } : {}) });
    }
    return result;
  }

  return { browse, search, cards, visibleDepartmentIds, memberDepartmentScopes, membersByEmail, membersById };
}
