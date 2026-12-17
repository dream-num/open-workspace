import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { GroupSpaceOption, GroupSpacePlan, GroupSpacePreview, GroupSpaceSettings } from "@open-workspace/core/groups";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ChatRepository, StoredConversation, StoredSpaceGroups } from "./repository.ts";

type Link = StoredSpaceGroups["links"][number];
type Roster = { active: string[]; pending: string[] };
type Options = {
  repository: ChatRepository;
  now(): number;
  directory?: Memberships;
  create(context: ExecutionContext, name: string): Promise<string>;
  add(context: ExecutionContext, space: StoredConversation, people: string[], revision: number): Promise<void>;
  remove(context: ExecutionContext, space: StoredConversation, user: string, revision: number): Promise<void>;
  checkGuests(context: ExecutionContext, space: StoredConversation, guests: string[]): Promise<void>;
  guestAllowed(workspace: string, user: string): Promise<boolean>;
  invite(workspace: string): Promise<boolean>;
  changed(context: ExecutionContext, conversation: string): Promise<void>;
};

function settings({ mode, add, remove }: GroupSpaceSettings): GroupSpaceSettings {
  return { mode, add, remove };
}

const stale = () => new WorkspaceError("conflict", "Group or space membership changed. Preview the link again.");
const denied = () => new WorkspaceError("forbidden", "Manage both the collaboration group and the Chat space to link them.");
const sorted = (ids: Iterable<string>) => [...new Set(ids)].sort();

// A first link imports existing members once. With future additions off, both a settings edit
// and worker delivery must retain pending imports without enrolling people who joined later.
function selectedUsers(members: string[], present: Set<string>, before: StoredSpaceGroups, previous: Link | undefined, add: boolean) {
  if (!previous || add) return members;
  const imported = new Set(previous.users);
  const managed = new Set(before.managed);
  return members.filter(user => present.has(user) || (managed.has(user) && imported.has(user)));
}

/** Compute the union once. Moving between two linked groups must never cause a leave/rejoin or a new history grant. */
function project(before: StoredSpaceGroups, links: Link[], roster: Roster): StoredSpaceGroups {
  const strict = links.some(link => link.mode === "strict");
  const current = new Set([...roster.active, ...roster.pending]);
  const was = new Set(before.links.flatMap(link => link.users));
  const wanted = new Set(links.flatMap(link => link.users));
  // Ending exclusive sync detaches the current roster, including the room manager.
  const detached = !strict && before.links.some(link => link.mode === "strict");
  const managed = new Set(detached ? [] : before.managed);
  const removing = new Set(before.removing);
  for (const old of before.links) {
    const next = links.find(link => link.groupId === old.groupId);
    if (next?.remove ?? old.remove) continue;
    const remaining = new Set(next?.users);
    for (const user of old.users) if (!remaining.has(user)) managed.delete(user);
  }
  for (const user of current) {
    if (strict) managed.add(user);
    if (!wanted.has(user) && managed.has(user)) removing.add(user);
  }
  for (const user of wanted) {
    if (removing.delete(user)) managed.add(user);
    if (strict || (!current.has(user) && !was.has(user))) managed.add(user);
  }
  return {
    ...before, links, managed: sorted([...managed].filter(user => wanted.has(user))),
    removing: sorted([...removing].filter(user => current.has(user))),
  };
}

export function groupSpaces(options: Options) {
  const { repository, directory } = options;
  // The local worker can consume the link event before the HTTP request has finished delivering
  // the roster. Queue only work for the same space. Revisions still fence writes from other processes.
  const pending = new Map<string, Promise<void>>();
  async function inSpace(workspace: string, conversation: string, run: () => Promise<void>) {
    const key = JSON.stringify([workspace, conversation]);
    const previous = pending.get(key) ?? Promise.resolve();
    const delivery = previous.then(run, run);
    pending.set(key, delivery);
    try { await delivery; } finally {
      if (pending.get(key) === delivery) pending.delete(key);
    }
  }

  async function read(workspace: string, conversation: string, store = repository): Promise<StoredSpaceGroups> {
    return (await store.spaceGroups(workspace, conversation))[0] ??
      { workspace, conversation, revision: 0, links: [], managed: [], removing: [] };
  }

  async function roster(space: StoredConversation, store = repository): Promise<Roster> {
    const members = await store.members(space.workspace, space.id);
    const invitations = await store.invitationsForConversation(space.workspace, space.id, "pending");
    return { active: sorted(members.filter(m => m.state === "active").map(m => m.user)), pending: sorted(invitations.map(i => i.user)) };
  }

  async function eligible(workspace: string, id: string) {
    if (!directory?.groupInfo) throw denied();
    const group = await directory.groupInfo(workspace, id);
    return group && !group.policyOnly && group.kind !== "department";
  }

  async function requireGroup(context: ExecutionContext, id: string) {
    if (!await eligible(context.workspace, id) || !await directory?.canManageGroup?.(context, id)) throw denied();
  }

  async function users(workspace: string, groupId: string) {
    if (!directory?.groupMemberUsers) throw denied();
    return sorted(await directory.groupMemberUsers(workspace, groupId));
  }

  async function departments(workspace: string) {
    if (!directory?.departmentSpaceIds) throw denied();
    return directory.departmentSpaceIds(workspace);
  }

  async function list(context: ExecutionContext, groupId?: string): Promise<GroupSpaceOption[]> {
    if (context.role === "guest") throw denied();
    if (groupId) await requireGroup(context, groupId);
    const { workspace } = context;
    const [rows, reserved, states] = await Promise.all([
      repository.activeConversationMemberships(workspace, context.actor.id), departments(workspace), repository.spaceGroups(workspace),
    ]);
    const byId = new Map(states.map(record => [record.conversation, record.links]));
    const result: GroupSpaceOption[] = [];
    for (const { conversation: room, member } of rows) {
      if (room.kind !== "space" || room.deletedAt || member.role !== "manager" || reserved.has(room.id)) continue;
      const links = byId.get(room.id) ?? [];
      const own = links.find(link => link.groupId === groupId);
      if (!own && links.some(link => link.mode === "strict")) continue;
      result.push({ id: room.id, name: room.name, exclusive: links.every(link => link === own), ...(own && { link: settings(own) }) });
    }
    return result;
  }

  async function plan(context: ExecutionContext, input: GroupSpacePlan) {
    const { workspace } = context;
    const actor = context.actor.id;
    await requireGroup(context, input.groupId);
    const space = input.conversation ? await repository.conversation(workspace, input.conversation) : undefined;
    const name = space?.name ?? input.name?.trim();
    if (input.conversation) {
      const member = await repository.member(workspace, input.conversation, actor);
      if (!space || space.deletedAt || space.kind !== "space" || member?.state !== "active" || member.role !== "manager"
        || (await departments(workspace)).has(space.id)) throw denied();
    }
    if (!name || name.length > 128) throw new WorkspaceError("invalid_input", "A space needs a name of at most 128 characters.");
    const before = await read(workspace, space?.id ?? "");
    const previous = before.links.find(link => link.groupId === input.groupId);
    const links = before.links.filter(link => link !== previous);
    const strict = input.mode === "strict";
    if (links.some(link => link.mode === "strict") || (strict && links.length)) throw denied();
    if (input.mode === "unlink" && !previous) throw stale();
    const current = space ? await roster(space) : { active: [actor], pending: [] };
    const present = new Set([...current.active, ...current.pending]);
    const members = selectedUsers(await users(workspace, input.groupId), present, before, previous, strict || input.add);
    if (strict && !members.includes(actor)) throw denied();
    if (input.mode !== "unlink") {
      const guests = await directory?.roles?.(workspace, members);
      const joiningGuests = members.filter(id => !present.has(id) && guests?.get(id) === "guest");
      if (joiningGuests.length) {
        if (!space?.allowsGuests) throw new WorkspaceError("forbidden", "Use a space that permits guests.");
        await options.checkGuests(context, space, joiningGuests);
      }
      links.push({ groupId: input.groupId, mode: input.mode, add: strict || input.add, remove: strict || input.remove, users: members });
    }
    const next = project(before, links, current);
    const matched = members.filter(id => present.has(id)).length;
    const labels = await directory?.memberDisplay?.(workspace, next.removing);
    const invite = await options.invite(workspace);
    const token = createHash("sha256").update(JSON.stringify([actor, input.groupId, name, current, next, invite, space?.version])).digest("hex");
    const preview: GroupSpacePreview = {
      token, existing: matched, invite,
      adding: next.managed.filter(user => !present.has(user)).length,
      keeping: [...present].filter(id => (input.mode === "unlink" || !members.includes(id)) && !next.removing.includes(id)).length,
      removing: next.removing.map(id => ({ id, name: labels?.get(id)?.name ?? id })),
    };
    return { space, name, current, next, preview };
  }

  // Provider calls must stay outside SQL transactions. Record intent first so retried deliveries converge.
  async function save(context: ExecutionContext, space: StoredConversation, current: Roster, state: StoredSpaceGroups) {
    const { workspace } = context;
    await repository.atomically(workspace, async store => {
      const currentSpace = await store.conversation(workspace, space.id);
      if (!currentSpace || currentSpace.deletedAt) throw stale();
      if (context.actor.kind !== "system") {
        const member = await store.member(workspace, space.id, context.actor.id);
        if (member?.role !== "manager" || member.state !== "active") throw denied();
      }
      const saved = await read(workspace, space.id, store);
      if (saved.revision !== state.revision || JSON.stringify(await roster(space, store)) !== JSON.stringify(current)) throw stale();
      await store.putSpaceGroups({ ...state, revision: state.revision + 1 });
      await options.changed(context, space.id);
    });
    await reconcile(context, space);
  }

  async function checkRevision(store: ChatRepository, workspace: string, id: string, revision: number) {
    if ((await read(workspace, id, store)).revision !== revision) throw stale();
  }

  async function reconcile(context: ExecutionContext, space: StoredConversation) {
    const { workspace } = context;
    const state = await read(workspace, space.id);
    try {
      await deliver(context, space, state);
    } catch (cause) {
      // Another process may have finished the same removals and advanced the revision.
      // Only accept that exact completion. A different plan still requires a new preview.
      if (!state.removing.length || !(cause instanceof WorkspaceError) || cause.code !== "conflict") throw cause;
      const saved = await read(workspace, space.id);
      if (!state.links.length && !saved.revision) return;
      const completed = { ...state, removing: [], revision: state.revision + 1 };
      if (JSON.stringify(saved) !== JSON.stringify(completed)) throw cause;
    }
  }

  async function deliver(context: ExecutionContext, space: StoredConversation, state: StoredSpaceGroups) {
    const { workspace, revision } = state;
    if (state.removing.length) {
      const removing = new Set(state.removing);
      await repository.atomically(workspace, async store => {
        await checkRevision(store, workspace, space.id, revision);
        for (const invitation of await store.invitationsForConversation(workspace, space.id, "pending")) {
          if (removing.has(invitation.user)) await store.putInvitation({ ...invitation, state: "declined", respondedAt: options.now() });
        }
      });
      for (const user of state.removing) {
        await checkRevision(repository, workspace, space.id, revision);
        await options.remove(context, space, user, revision);
      }
    }
    const current = await roster(space);
    const existing = new Set([...current.active, ...current.pending]);
    const missing = state.managed.filter(id => !existing.has(id));
    if (missing.length) {
      await checkRevision(repository, workspace, space.id, revision);
      await options.add(context, space, missing, revision);
    }
    if (state.removing.length) {
      await repository.atomically(workspace, async store => {
        await checkRevision(store, workspace, space.id, revision);
        await store.putSpaceGroups({ ...state, removing: [], revision: revision + 1 });
      });
    }
  }

  async function apply(context: ExecutionContext, input: GroupSpacePlan & { token: string; confirmRemoval?: boolean }) {
    const { space, name, next, current, preview } = await plan(context, input);
    if (input.token !== preview.token || (preview.removing.length && !input.confirmRemoval)) throw stale();
    const id = space?.id ?? await options.create(context, name);
    const target = space ?? await repository.conversation(context.workspace, id);
    if (!target) throw stale();
    await inSpace(context.workspace, id, () => save(context, target, current, { ...next, conversation: id }));
    return { conversation: id };
  }

  async function sync(context: ExecutionContext, conversation?: string) {
    const { workspace } = context;
    const records = await repository.spaceGroups(workspace, conversation);
    if (!records.length) return;
    // Events for a child group can change several parents. Expand each distinct source only once per delivery.
    const cache = new Map<string, string[] | undefined>();
    async function refresh(id: string) {
      const before = await read(workspace, id);
      if (!before.links.length && !before.removing.length) return;
      const space = await repository.conversation(workspace, id);
      if (!space || space.deletedAt) return;
      const current = await roster(space);
      const present = new Set([...current.active, ...current.pending]);
      const links: Link[] = [];
      for (const link of before.links) {
        const id = link.groupId;
        if (!cache.has(id)) cache.set(id, await eligible(workspace, id) ? await users(workspace, id) : undefined);
        const fresh = cache.get(id);
        if (!fresh) continue;
        const selected = selectedUsers(fresh, present, before, link, link.add);
        const roles = await directory?.roles?.(workspace, selected);
        const allowed: string[] = [];
        for (const user of selected) {
          if (roles?.get(user) === "guest" && !present.has(user) &&
            (!space.allowsGuests || !await options.guestAllowed(workspace, user))) continue;
          allowed.push(user);
        }
        links.push({ ...link, users: allowed });
      }
      const next = project(before, links, current);
      if (JSON.stringify(next) !== JSON.stringify(before)) await save(context, space, current, next);
      else if (before.removing.length || before.managed.some(id => !present.has(id))) await reconcile(context, space);
    }
    // A failed provider call must not postpone revocations in unrelated spaces.
    const failures: unknown[] = [];
    for (const record of records) {
      try { await inSpace(workspace, record.conversation, () => refresh(record.conversation)); }
      catch (cause) { failures.push(cause); }
    }
    if (failures.length) throw failures[0];
  }

  async function sources(context: ExecutionContext, id: string) {
    const state = await read(context.workspace, id);
    if (!state.links.length) return;
    const names = await directory?.visibleMembershipNames?.(context, state.links.map(link => link.groupId));
    const managed = new Set(state.managed);
    const entries = state.links.map(link => ({ users: new Set(link.users), name: names?.get(link.groupId) }));
    return (user: string) => {
      const matches = entries.filter(entry => entry.users.has(user));
      return { manual: !managed.has(user), groups: matches.flatMap(entry => entry.name ? [entry.name] : []), hidden: matches.some(entry => !entry.name) };
    };
  }
  async function checkAdmission(workspace: string, conversation: string, people: string[], store = repository, revision?: number) {
    const state = await read(workspace, conversation, store);
    if (revision !== undefined && state.revision !== revision) throw stale();
    if (state.removing.some(user => people.includes(user))) throw stale();
    const strict = state.links.find(link => link.mode === "strict");
    if (strict && people.some(user => !strict.users.includes(user))) {
      throw new WorkspaceError("forbidden", "Only members of the linked group can join this space.");
    }
    return Boolean(strict);
  }

  // An explicit addition is a separate source. Leaving or declining also ends automatic delivery
  // until the person joins a linked group again.
  async function forgetManaged(store: ChatRepository, workspace: string, conversation: string, users: string[]) {
    const state = await read(workspace, conversation, store);
    if (!state.links.length || state.links.some(link => link.mode === "strict")) return;
    const managed = state.managed.filter(id => !users.includes(id));
    if (managed.length !== state.managed.length) await store.putSpaceGroups({ ...state, managed, revision: state.revision + 1 });
  }

  return { list, checkAdmission, checkRevision, forgetManaged, preview: async (context: ExecutionContext, input: GroupSpacePlan) => (await plan(context, input)).preview, apply, sync, sources };
}
