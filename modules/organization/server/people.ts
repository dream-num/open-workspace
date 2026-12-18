import type { ExecutionContext } from "@open-workspace/core/context";
import { ancestorIdsOf, formatDepartmentPath } from "@open-workspace/core/departments";
import type { DirectoryAdminSettings } from "@open-workspace/core/directory-admin";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { LocaleTag } from "@open-workspace/core/localization";
import { administers, type Group, type Member } from "@open-workspace/core/organization";
import {
  GET_LIMIT, GROUP_CARD_MEMBERS, peopleCapabilities, SEARCH_LIMIT, type DirectoryCard, type DirectoryEntry, type DirectoryKind, type DirectoryMemberState, type DirectoryRank,
  type GroupCardMember, type PeopleSearchInput, type PeopleSearchResult,
} from "@open-workspace/core/people";
import { contentLanguage, indexText, searchQuery, type IndexedText } from "@open-workspace/intl/search";
import { intlTextProvider } from "@open-workspace/intl/text";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { AgentSource, DirectoryAgent, SharedPlaces } from "@open-workspace/server-core/directory";
import { isOrgAdmin } from "./admin-scopes.ts";
import { directoryCandidates, type OrganizationRepository } from "./repository.ts";

/*
 * The directory every app finds people in (PE1; PEO-001 to PEO-003, PEO-008; decision 0030), and the rule of who may
 * find whom, which is checked here on every call, whatever the page or a program asks:
 *
 * 1. The organization is the caller's: every read is scoped by `context.workspace`, which the server took from the
 *    caller's session or token after looking up their membership. No input names an organization, so nobody finds
 *    anyone of another organization, nor learns that an id exists there.
 * 2. A member (owner, admin, member) finds the organization's active members and guests, its groups, and the agents
 *    of its active members. Suspended and removed members are found by nobody.
 * 3. A guest, and a service account (which stands as a guest unless administration was given to it and opened, as
 *    its principal says), finds only the people it shares a place with, as the modules that keep places answer
 *    through `DIRECTORY` (platform/server-core/src/directory.ts), and itself. No group, no agent. With no module
 *    answering, it finds only itself: the rule fails closed. A module that fails to answer is left out, never
 *    replaced by the organization.
 * 4. What the caller says of the place (`among`) and of their recent work (`recent`) only orders the answer: it is
 *    intersected with what rule 2 or 3 lets them find, so naming an id there reveals nothing.
 * 5. `get` answers only for the ids the caller may find and leaves out the rest, so someone hidden and someone who does
 *    not exist are answered the same way. Its card shows a person's groups only to a member, who may see groups.
 *
 * 6. A group's card (PE2, PEO-009) shows everyone who finds the group its name, description and size, and whether they
 *    administer it. Its members, the members of the groups it holds under those groups, and its administrators are
 *    shown as the organization decides (`Organization.groupMembers`): to everyone who finds it, or only to the people in
 *    it, directly or through a group it holds; the organization's administrators and the group's own always see them.
 *    The same rule leaves a group out of a person's card, and refuses organization.group.members, for whoever may not
 *    see its members, so that no other way tells who is in it.
 *
 * Matching follows PEO-003 and G5: from the second character typed at the latest, a person is found by the start of
 * their name and of each word of it, of the reading given for it and its initials, and of their address before the @
 * (the whole address when an @ is typed), each folded as the reader's language compares (platform/intl/src/search.ts).
 * A person is found from the moment their membership exists, whether or not they have signed in (PAT-10).
 */

const DEFAULT_LIMIT = 20;

/** What the caller may find, decided once per call. */
interface Sight {
  organization: boolean;
  /** For a guest: the user ids they may find. */
  people?: Set<string>;
}

type Field = "name" | "reading" | "email";
const QUALITY: Record<Field, number> = { name: 0, reading: 1, email: 2 };
const KIND_ORDER: Record<DirectoryKind, number> = { person: 0, group: 1, agent: 2 };

/** The initials of a reading, word by word: "Wang Xiao Ming" is found by "wxm". */
const initials = (reading: string) => reading.split(/[\s\-'·・]+/u).filter(Boolean).map((word) => [...word][0]).join("");

export interface DirectorySources {
  places(): SharedPlaces[];
  agents(): AgentSource[];
  /** A person's time zone, for the card. */
  timeZone?(workspace: string, userId: string): Promise<string | undefined>;
  /** Publishes that a member's reading changed, inside the change's transaction. */
  news?: ReadingNews;
  /** Checks whether a delegated department administrator can manage `targetUserId`'s profile. */
  canManageMember?(context: ExecutionContext, targetUserId: string): Promise<boolean>;
  /** Resolves department ids visible to `context` under `organization.directoryVisibility` (`undefined` = all visible). */
  visibleDepartments?(context: ExecutionContext): Promise<Set<string> | undefined>;
  /** Effective employee directory administration rules for the workspace (BP38; ORG-BP-002). */
  directorySettings?(workspace: string): Promise<DirectoryAdminSettings>;
  /** Whether departed (not erased) members keep their last profile photo (`organization.departed.showAvatar`, OFF1). */
  showDepartedAvatar?(workspace: string): Promise<boolean>;
  log?(error: unknown): void;
}

/** What one caller may see of the organization's groups (PEO-009), decided once per call and asked group by group. */
export interface GroupSight {
  /** Whether the caller administers the group: the organization's administrators. */
  administers(group: string): Promise<boolean>;
  /** Whether the caller may see who is in the group. */
  members(group: string): Promise<boolean>;
}

export function groupSight(repository: OrganizationRepository) {
  return async (context: ExecutionContext): Promise<GroupSight> => {
    const organizationAdministrator = administers(context.role) || context.scopes.includes("admin");
    const rule = organizationAdministrator ? "organization" : (await repository.organization(context.workspace))?.groupMembers ?? "organization";
    let inside: Promise<Set<string>> | undefined;
    const own = () => inside ??= repository.groupsOf(context.workspace, context.actor.id).then((groups) => new Set(groups));
    return {
      administers: async () => organizationAdministrator,
      members: async (group) => rule === "organization" || organizationAdministrator || (await own()).has(group),
    };
  };
}

/** Discovery and membership visibility are distinct. Apply discovery before ranking or returning a card. */
export async function visibleDirectoryGroups(repository: OrganizationRepository, context: ExecutionContext, departments?: Set<string>, ids?: string[]) {
  if (!context.role || context.role === "guest" || context.actor.kind === "system") return [];
  const groups = (await repository.groups(context.workspace, ids)).filter(group =>
    !group.policyOnly && (group.kind !== "department" || !group.departmentId || !departments || departments.has(group.departmentId)));
  if (isOrgAdmin(context) || !groups.length) return groups;
  const settings = await repository.allGroupSettings(context.workspace);
  if (!groups.some(group => settings.get(group.id)?.discoverable === false)) return groups;
  const own = new Set(await repository.groupsOf(context.workspace, context.actor.id));
  return groups.filter(group => settings.get(group.id)?.discoverable !== false || own.has(group.id));
}

export function peopleDirectory(repository: OrganizationRepository, sources: DirectorySources) {
  const sightOfGroups = groupSight(repository);
  const findsOrganization = (context: ExecutionContext) =>
    context.role !== undefined && context.role !== "guest" && context.actor.kind !== "system";

  async function sight(context: ExecutionContext): Promise<Sight> {
    if (findsOrganization(context)) {
      if (!isOrgAdmin(context) && sources.directorySettings) {
        const rules = await sources.directorySettings(context.workspace);
        if (rules?.sharing === "disabled") {
          return { organization: false, people: new Set([context.actor.id]) };
        }
      }
      return { organization: true };
    }
    const people = new Set<string>();
    if (context.actor.kind === "system" || !context.role) return { organization: false, people };
    people.add(context.actor.id);
    for (const source of sources.places()) {
      try {
        for (const id of await source.peopleSharedWith(context.workspace, context.actor.id)) people.add(id);
      } catch (error) {
        sources.log?.(error);
      }
    }
    return { organization: false, people };
  }

  /** The active members the caller may find, with their roles. */
  async function people(context: ExecutionContext, seen: Sight, ids?: string[], query?: string): Promise<Member[]> {
    const wanted = ids ?? (seen.organization ? undefined : [...seen.people ?? []]);
    if (wanted && !wanted.length) return [];
    const found = await repository.members(context.workspace, wanted, !wanted && query ? directoryCandidates(query) : undefined);
    const adminViewer = isOrgAdmin(context);
    return found.filter((member) =>
      member.state === "active"
      && (seen.organization || seen.people?.has(member.userId))
      && (adminViewer || member.userId === context.actor.id || !member.hiddenFromDirectory),
    );
  }

  async function agents(context: ExecutionContext, seen: Sight, of?: string[]): Promise<DirectoryAgent[]> {
    if (!seen.organization) return [];
    const all: DirectoryAgent[] = [];
    for (const source of sources.agents()) {
      try { all.push(...await source.agents(context.workspace, of)); } catch (error) { sources.log?.(error); }
    }
    return all;
  }

  const personEntry = (member: Member, hideEmail = false): DirectoryEntry => ({
    kind: "person", id: member.userId, name: member.name,
    ...(member.email && !hideEmail ? { email: member.email } : {}), ...(member.picture ? { picture: member.picture } : {}),
    ...(member.reading ? { reading: member.reading } : {}), ...(member.role === "guest" ? { guest: true as const } : {}),
  });
  const groupEntry = (group: Group): DirectoryEntry => ({
    kind: "group", id: group.id, name: group.name, ...(group.email ? { email: group.email } : {}), memberCount: group.memberCount,
  });

  /** The texts an entry is found by, in the languages they are written in. */
  function textsOf(entry: DirectoryEntry, language: LocaleTag): IndexedText[] {
    const texts = [indexText("name", entry.name, contentLanguage(entry.name, language))];
    if (entry.reading) {
      const tag = contentLanguage(entry.reading, "und");
      texts.push(indexText("reading", entry.reading, tag));
      // The whole reading in one piece and its initials are other spellings of the same name (GLB-048's aliases).
      const joined = entry.reading.replace(/[\s\-'·・]+/gu, "");
      if (joined !== entry.reading) texts.push(indexText("reading", joined, tag));
      const first = initials(entry.reading);
      if (first.length > 1) texts.push(indexText("reading", first, tag));
    }
    if (entry.email) texts.push(indexText("email", entry.email.split("@")[0], "und"));
    return texts;
  }

  async function search(input: PeopleSearchInput, context: ExecutionContext): Promise<PeopleSearchResult> {
    const wanted = input.ids && [...new Set(input.ids)].slice(0, GET_LIMIT);
    if (wanted && !wanted.length) return { results: [], more: false };
    const seen = await sight(context);
    const language = context.localization?.uiLocale ?? "en-US";
    const kinds = new Set<DirectoryKind>(input.kinds?.length ? input.kinds : ["person", "group", "agent"]);
    const limit = Math.min(Math.max(1, input.limit ?? DEFAULT_LIMIT), SEARCH_LIMIT);
    const offset = Math.max(0, input.offset ?? 0);
    const end = offset + limit;
    const query = searchQuery(input.query ?? "");
    // A literal ASCII name prefix is already the best match. Keep locale-specific case folding with Intl.
    const plainPrefix = /^[a-z0-9]+$/i.test(query.text) && !/^(tr|az)\b/i.test(language) ? query.text.toLowerCase() : undefined;
    const emailPrefix = query.text.includes("@") ? query.text.toLowerCase() : undefined;
    const among = new Set(input.among ?? []);
    const recent = new Map((input.recent ?? []).map((id, index) => [id, index] as const));

    function matched(entry: DirectoryEntry): Field | undefined {
      if (query.empty) return "name";
      if (emailPrefix) return entry.email?.toLowerCase().startsWith(emailPrefix) ? "email" : undefined;
      if (plainPrefix && /^[\x20-\x7e]+$/.test(entry.name) && entry.name.slice(0, plainPrefix.length).toLowerCase() === plainPrefix) return "name";
      return query.match(textsOf(entry, language))?.field as Field | undefined;
    }

    const collator = intlTextProvider.collator(language, { usage: "sort", sensitivity: "base" });
    type Scored = { entry: DirectoryEntry; tier: number; quality: number };
    const compare = (left: Scored, right: Scored) => KIND_ORDER[left.entry.kind] - KIND_ORDER[right.entry.kind] || left.tier - right.tier
      || left.quality - right.quality || collator.compare(left.entry.name, right.entry.name) || left.entry.id.localeCompare(right.entry.id);
    const scored: Scored[] = [];
    function consider(entry: DirectoryEntry) {
      const field = matched(entry);
      if (!field) return;
      // Ranking stays within what the rule lets the caller find: `among` and `recent` only order it.
      const rank: DirectoryRank = entry.kind === "person" && among.has(entry.id) ? "place" : entry.kind === "person" && recent.has(entry.id) ? "recent" : "directory";
      const tier = rank === "place" ? 0 : rank === "recent" ? 1 + (recent.get(entry.id) ?? 0) / 1000 : 2;
      scored.push({ entry: { ...entry, rank }, tier, quality: QUALITY[field] });
      // Retain the best prefix and one extra match for `more` instead of sorting the whole directory.
      if (scored.length >= 2 * (end + 1)) {
        scored.sort(compare);
        scored.length = end + 1;
      }
    }

    // Kinds sort before rank, so later kinds cannot change a page that already has a further match.
    const members = kinds.has("person") ? await people(context, seen, wanted, query.text) : [];
    if (members.length) {
      const rules = context.role === "guest" ? await sources.directorySettings?.(context.workspace) : undefined;
      for (const member of members) consider(personEntry(member, rules?.externalSharing === "none" && member.userId !== context.actor.id));
    }
    if (scored.length <= end && kinds.has("group") && seen.organization) {
      const visibleDepts = await sources.visibleDepartments?.(context);
      for (const group of await visibleDirectoryGroups(repository, context, visibleDepts, wanted)) {
        consider(groupEntry(group));
      }
    }
    if (scored.length <= end && kinds.has("agent") && seen.organization) {
      const choices = await agents(context, seen);
      const selected = wanted ? choices.filter((agent) => wanted.includes(agent.id)) : choices;
      // An agent id may be requested without its owner's id. Apply the same visibility check to the owner.
      const owners = !wanted && query.empty && kinds.has("person") ? members : await people(context, seen, [...new Set(selected.map((agent) => agent.of))]);
      const active = new Map(owners.map((member) => [member.userId, member]));
      for (const agent of selected) {
        const person = active.get(agent.of);
        if (person) {
          consider({
            kind: "agent",
            id: agent.id,
            name: agent.name,
            ...(agent.picture ? { picture: agent.picture } : {}),
            of: agent.of,
            ofName: person.name,
            ...(person.picture ? { ofPicture: person.picture } : {}),
            ofState: "active",
            ...(agent.face ? { face: agent.face } : {}),
          });
        }
      }
    }
    scored.sort(compare);
    const results = scored.slice(offset, end).map(({ entry }) => entry);
    await attachGroupPictures(context.workspace, results.filter(entry => entry.kind === "group"));
    return { results, more: scored.length > end };
  }

  // Resolve only visible groups on this page, never every group in the workspace.
  async function attachGroupPictures(workspace: string, groups: { id: string; picture?: string; members?: GroupCardMember[] }[]) {
    if (!groups.length) return;
    const entries = [...groups];
    for (const group of entries) {
      for (const member of group.members ?? []) {
        if (member.kind === "group") entries.push(member);
      }
    }
    const pictures = await repository.groupAvatars(workspace, [...new Set(entries.map(group => group.id))]);
    for (const group of entries) {
      const png = pictures.get(group.id);
      if (png) group.picture = "data:image/png;base64," + png;
    }
  }

  /**
   * A group's card for one caller: what everyone who finds it sees, and its members and administrators where the
   * caller may see them. People are the active members the caller finds; a group it holds is listed with its own
   * members under it, at most `GROUP_CARD_MEMBERS` entries in all, people before groups at each level.
   */
  async function groupCard(group: Group, context: ExecutionContext, sees: GroupSight, active: Map<string, Member>, groups: Map<string, Group>): Promise<DirectoryCard> {
    const card: DirectoryCard = {
      ...groupEntry(group), ...(group.description ? { description: group.description } : {}),
      ...(group.kind === "department" ? {
        groupKind: "department" as const,
        ...(group.departmentId ? { departmentGroupId: group.departmentId } : {}),
        ...(group.includeDescendants !== undefined ? { includeDescendants: group.includeDescendants } : {}),
      } : {}),
      administers: await sees.administers(group.id), membersVisible: await sees.members(group.id),
    };
    if (!card.membersVisible) return card;
    let room = GROUP_CARD_MEMBERS;
    let more = false;
    const walk = async (id: string, above: Set<string>): Promise<GroupCardMember[]> => {
      const shown: GroupCardMember[] = [];
      for (const member of await repository.groupMembers(context.workspace, id)) {
        const person = member.kind === "user" ? active.get(member.id) : undefined;
        const held = member.kind === "group" ? groups.get(member.id) : undefined;
        if (!person && !held) continue;
        if (room === 0) { more = true; break; }
        room -= 1;
        if (person) {
          shown.push({
            kind: "person", id: person.userId, name: person.name, ...(person.email ? { email: person.email } : {}),
            ...(person.picture ? { picture: person.picture } : {}), ...(person.role === "guest" ? { guest: true as const } : {}),
          });
          continue;
        }
        const entry: GroupCardMember = { kind: "group", id: held!.id, name: held!.name, ...(held!.email ? { email: held!.email } : {}), memberCount: held!.memberCount };
        // A group never holds itself; the path is kept anyway, so that a store that let one through cannot loop here.
        if (!above.has(held!.id)) {
          const inner = await walk(held!.id, new Set([...above, held!.id]));
          if (inner.length) entry.members = inner;
        }
        shown.push(entry);
      }
      return shown;
    };
    card.members = await walk(group.id, new Set([group.id]));
    if (more) card.membersMore = true;
    return card;
  }

  async function get({ ids }: { ids: string[] }, context: ExecutionContext): Promise<{ people: DirectoryCard[] }> {
    const asked = [...new Set(ids)].slice(0, GET_LIMIT);
    const seen = await sight(context);
    const found = new Map<string, DirectoryCard>();
    const members = await people(context, seen, asked);
    const visibleDepts = seen.organization ? await sources.visibleDepartments?.(context) : undefined;
    const groups = seen.organization ? await visibleDirectoryGroups(repository, context, visibleDepts) : [];
    const groupNames = new Map(groups.filter(group => group.kind !== "department").map((group) => [group.id, group.name]));
    // Groups are the directory's: a guest sees none of them (decision 0020), and nobody asks what they may see of them.
    const sees = seen.organization ? await sightOfGroups(context) : undefined;

    // Preload org-wide reporting & department data once when resolving person cards for non-guest callers (DEP-024).
    let activeOrgMembers: Map<string, Member> | undefined;
    let directReportCounts: Map<string, number> | undefined;
    let memberDeptsMap: Map<string, { primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }> | undefined;
    let deptDisplayPaths: Map<string, string> | undefined;
    let inVisibleDept: (userId: string) => boolean = () => true;
    if (seen.organization && members.length > 0) {
      const [allOrgMembers, allDepts, allMemberDepts] = await Promise.all([
        repository.members(context.workspace),
        repository.departments(context.workspace, { includeArchived: true }),
        repository.allMemberDepartments(context.workspace, visibleDepts ? undefined : members.map((m) => m.userId)),
      ]);
      activeOrgMembers = new Map(
        allOrgMembers.filter((m) => m.state === "active" && m.role !== "guest").map((m) => [m.userId, m]),
      );
      memberDeptsMap = allMemberDepts;
      if (visibleDepts !== undefined) {
        inVisibleDept = (userId: string): boolean => {
          if (userId === context.actor.id) return true;
          const dm = allMemberDepts.get(userId);
          if (!dm) return false;
          return (dm.primaryDepartmentId !== null && visibleDepts.has(dm.primaryDepartmentId))
            || dm.secondaryDepartmentIds.some((deptId) => visibleDepts.has(deptId));
        };
      }
      directReportCounts = new Map<string, number>();
      for (const m of activeOrgMembers.values()) {
        if (!inVisibleDept(m.userId)) continue;
        if (m.managerId && activeOrgMembers.has(m.managerId)) {
          directReportCounts.set(m.managerId, (directReportCounts.get(m.managerId) ?? 0) + 1);
        }
      }
      const byDeptId = new Map(allDepts.map((d) => [d.id, d]));
      deptDisplayPaths = new Map();
      for (const d of allDepts) {
        if (d.state !== "active") continue;
        if (visibleDepts && !visibleDepts.has(d.id)) continue;
        const names = ancestorIdsOf(d.path)
          .filter((id) => !visibleDepts || visibleDepts.has(id))
          .map((id) => byDeptId.get(id)?.name ?? id);
        deptDisplayPaths.set(d.id, formatDepartmentPath(names));
      }
    }

    const org = members.length > 0 || asked.length > 0 ? await repository.organization(context.workspace) : undefined;
    const rules = sources.directorySettings ? await sources.directorySettings(context.workspace) : undefined;
    const adminViewer = isOrgAdmin(context);
    const visibleFields = new Set<string>(rules?.visibleFields ?? ["title", "department", "manager", "phone", "location", "customAttributes"]);
    const attrDefsByKey = new Map((rules?.customAttributes ?? []).map((attr) => [attr.key, attr]));
    const isGuest = context.role === "guest";
    const externalMode = rules?.externalSharing ?? "organization_users";
    const canSeeFieldFor = (fullView: boolean, field: string) => {
      if (fullView) return true;
      if (isGuest) {
        if (externalMode === "none") return false;
        if (externalMode === "organization_users") return (field === "title" || field === "department") && visibleFields.has(field);
        return visibleFields.has(field);
      }
      return visibleFields.has(field);
    };

    for (const member of members) {
      const selfView = member.userId === context.actor.id;
      const fullView = adminViewer || selfView;
      const canSeeField = (field: string) => canSeeFieldFor(fullView, field);
      const card: DirectoryCard = personEntry(member, isGuest && externalMode === "none" && !selfView);
      if (member.bio) card.bio = member.bio;
      if (org?.name) card.organizationName = org.name;
      if (sees) {
        const of = (await repository.groupsOf(context.workspace, member.userId)).filter((id) => groupNames.has(id));
        // A group whose members the reader may not see does not say on someone's card that they are in it.
        const shown: string[] = [];
        for (const id of of) if (await sees.members(id)) shown.push(id);
        card.groups = shown.map((id) => ({ id, name: groupNames.get(id)! })).sort((left, right) => left.name.localeCompare(right.name));
      }
      if (seen.organization) {
        if (member.title && canSeeField("title")) card.title = member.title;
        const primaryDeptId = memberDeptsMap?.get(member.userId)?.primaryDepartmentId;
        if (primaryDeptId && deptDisplayPaths?.has(primaryDeptId) && canSeeField("department")) {
          card.departmentId = primaryDeptId;
          card.departmentPath = deptDisplayPaths.get(primaryDeptId);
        }
        if (inVisibleDept(member.userId) && canSeeField("manager")) {
          const manager = member.managerId ? activeOrgMembers?.get(member.managerId) : undefined;
          if (manager && inVisibleDept(manager.userId) && (adminViewer || manager.userId === context.actor.id || !manager.hiddenFromDirectory)) {
            card.manager = { id: manager.userId, name: manager.name };
          }
          const reports = directReportCounts?.get(member.userId) ?? 0;
          if (reports > 0) card.directReportCount = reports;
        }
      } else if (isGuest && externalMode !== "none") {
        if (member.title && canSeeField("title")) card.title = member.title;
      }
      if (member.phone && canSeeField("phone")) card.phone = member.phone;
      if (member.location && canSeeField("location")) card.location = member.location;
      if (member.employeeId && canSeeField("employeeId")) card.employeeId = member.employeeId;
      if (member.costCenter && canSeeField("costCenter")) card.costCenter = member.costCenter;
      if (member.customAttributes && canSeeField("customAttributes")) {
        const filtered: Record<string, string | number | boolean> = {};
        for (const [attrKey, val] of Object.entries(member.customAttributes)) {
          const def = attrDefsByKey.get(attrKey);
          if (!def) continue;
          if (adminViewer || def.visibility === "organization" || (selfView && def.selfEditable)) filtered[attrKey] = val;
        }
        if (Object.keys(filtered).length > 0) card.customAttributes = filtered;
      }
      const zone = await sources.timeZone?.(context.workspace, member.userId).catch(() => undefined);
      if (zone) card.timeZone = zone;
      found.set(member.userId, card);
    }
    // Resolve departed/erased member ids into read-only historical cards (OFF1). Active organization members resolve
    // any departed member in the workspace; guests resolve only departed people they share a place with.
    const unresolvedPeople = asked.filter((id) => !found.has(id) && (seen.organization || seen.people?.has(id)));
    let departedAvatarAllowed: boolean | undefined;
    const allowDepartedAvatar = async () => {
      if (departedAvatarAllowed === undefined) {
        departedAvatarAllowed = sources.showDepartedAvatar
          ? await sources.showDepartedAvatar(context.workspace).catch(() => true)
          : true;
      }
      return departedAvatarAllowed;
    };
    if (unresolvedPeople.length > 0) {
      const snapshots = await repository.memberSnapshots(context.workspace, unresolvedPeople);
      const departedSnapshots = snapshots.filter((entry) => entry.state === "departed");
      if (departedSnapshots.length > 0) {
        const keepAvatar = await allowDepartedAvatar();
        for (const snapshot of departedSnapshots) {
          if (snapshot.erased || snapshot.erasedAt !== undefined) {
            found.set(snapshot.userId, {
              kind: "person",
              id: snapshot.userId,
              name: "Former user",
              memberState: "erased",
              ...(snapshot.departedAt !== undefined ? { departedAt: snapshot.departedAt } : {}),
              ...(org?.name ? { organizationName: org.name } : {}),
            });
            continue;
          }
          const card: DirectoryCard = {
            kind: "person",
            id: snapshot.userId,
            name: snapshot.name || "Former user",
            ...(snapshot.email && !(isGuest && externalMode === "none") ? { email: snapshot.email } : {}),
            ...(keepAvatar && snapshot.picture ? { picture: snapshot.picture } : {}),
            ...(snapshot.role === "guest" ? { guest: true as const } : {}),
            memberState: "departed",
            ...(snapshot.departedAt !== undefined ? { departedAt: snapshot.departedAt } : {}),
            ...(org?.name ? { organizationName: org.name } : {}),
            ...(snapshot.title && canSeeFieldFor(adminViewer, "title") ? { title: snapshot.title } : {}),
            ...(snapshot.departmentPath && canSeeFieldFor(adminViewer, "department") ? { departmentPath: snapshot.departmentPath } : {}),
          };
          found.set(snapshot.userId, card);
        }
      }
    }

    const cards = groups.filter((group) => asked.includes(group.id) && !found.has(group.id));
    if (cards.length && sees) {
      const active = new Map((await people(context, seen)).map((member) => [member.userId, member]));
      const byId = new Map(groups.map((group) => [group.id, group]));
      const entries: DirectoryCard[] = [];
      for (const group of cards) entries.push(await groupCard(group, context, sees, active, byId));
      await attachGroupPictures(context.workspace, entries);
      for (const entry of entries) found.set(entry.id, entry);
    }
    const missing = asked.filter((id) => !found.has(id));
    if (missing.length && seen.organization) {
      const active = new Map((await people(context, seen)).map((member) => [member.userId, member]));
      const listedAgents = await agents(context, seen);
      const matchedAgents = listedAgents.filter((agent) => missing.includes(agent.id));
      const nonActiveOwners = [...new Set(matchedAgents.map((agent) => agent.of).filter((ownerId) => !active.has(ownerId)))];
      const departedOwners = nonActiveOwners.length > 0
        ? new Map((await repository.memberSnapshots(context.workspace, nonActiveOwners)).filter((entry) => entry.state === "departed").map((entry) => [entry.userId, entry]))
        : new Map<string, Member>();
      const keepAvatar = departedOwners.size > 0 ? await allowDepartedAvatar() : true;
      for (const agent of matchedAgents) {
        const activeOwner = active.get(agent.of);
        if (activeOwner) {
          found.set(agent.id, {
            kind: "agent",
            id: agent.id,
            name: agent.name,
            ...(agent.picture ? { picture: agent.picture } : {}),
            of: agent.of,
            ofName: activeOwner.name,
            ...(activeOwner.picture ? { ofPicture: activeOwner.picture } : {}),
            ofState: "active",
            ...(agent.face ? { face: agent.face } : {}),
          });
          continue;
        }
        const departedOwner = departedOwners.get(agent.of);
        if (departedOwner) {
          const erased = Boolean(departedOwner.erased || departedOwner.erasedAt !== undefined);
          const ofState: DirectoryMemberState = erased ? "erased" : "departed";
          found.set(agent.id, {
            kind: "agent",
            id: agent.id,
            name: agent.name,
            ...(agent.picture ? { picture: agent.picture } : {}),
            of: agent.of,
            ofName: erased ? "Former user" : (departedOwner.name || "Former user"),
            ...(!erased && keepAvatar && departedOwner.picture ? { ofPicture: departedOwner.picture } : {}),
            ofState,
            ...(agent.face ? { face: agent.face } : {}),
          });
        }
      }
    }
    return { people: asked.flatMap((id) => found.get(id) ?? []) };
  }

  async function update({ userId, reading }: { userId?: string; reading: string }, context: ExecutionContext): Promise<DirectoryCard> {
    const target = userId ?? context.actor.id;
    const own = target === context.actor.id && (context.actor.kind === "person" || context.actor.kind === "agent");
    if (!own && !administers(context.role) && !context.scopes.includes("admin")) {
      const canManage = await sources.canManageMember?.(context, target);
      if (!canManage) {
        throw new WorkspaceError("forbidden", "Only the organization's administrators set how someone else's name is read.");
      }
    } else if (own && !administers(context.role) && !context.scopes.includes("admin") && sources.directorySettings) {
      const rules = await sources.directorySettings(context.workspace);
      if (rules && !rules.editableFields.includes("reading")) {
        throw new WorkspaceError("forbidden", "Your organization does not allow members to edit their own name reading.");
      }
    }
    const value = reading.trim().replace(/\s+/g, " ") || undefined;
    return repository.atomically(async (store) => {
      const member = await store.member(context.workspace, target);
      if (!member || member.state !== "active") throw new WorkspaceError("not_found", "That person is not a member of this organization.");
      await store.setReading(context.workspace, target, value);
      await sources.news?.(context, { userId: target, role: member.role, state: member.state, reading: value ?? "" });
      const saved = await store.member(context.workspace, target);
      return personEntry(saved!);
    });
  }

  return { search, get, update, sight };
}

/** The directory's capabilities. */
export function directoryCapabilities(repository: OrganizationRepository, sources: DirectorySources): Capability[] {
  const directory = peopleDirectory(repository, sources);
  return [
    { definition: peopleCapabilities.search, run: directory.search as Capability["run"] },
    { definition: peopleCapabilities.get, run: directory.get as Capability["run"] },
    { definition: peopleCapabilities.update, run: directory.update as Capability["run"] },
  ];
}

/** Publishes that a member's reading changed, inside the change's transaction. */
export type ReadingNews = (context: ExecutionContext, data: { userId: string; role: string; state: string; reading: string }) => Promise<void>;
