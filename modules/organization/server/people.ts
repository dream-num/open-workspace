import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Member } from "@open-workspace/core/organization";
import { personKinds, type DirectoryEntry, type DirectoryReason, type PersonCardData, type PersonKind } from "@open-workspace/core/people";
import type { ResourceRef } from "@open-workspace/core/resource";
import { matchesReading, nameOrder, readingsOf, type PinyinReader } from "@open-workspace/intl/readings";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import type { OrganizationRepository } from "./repository.ts";

/*
 * The directory every app finds people in (PE1, decision 0030; PEO-001, PEO-002, PEO-008): its members, its groups,
 * and later the members' Workspace Agents and contacts, under the organization's policy of who may find whom. A
 * member finds the organization; a guest finds only the people they share something with, which the authorization
 * service answers for the documents shared with them (chat and to-dos join when they come). A name is found by its
 * words, its address and its readings (platform/intl/src/readings.ts), and the people of the place a picker is for
 * come first, then those worked with lately, then the rest, as the reader's language sorts them.
 *
 * Whom a guest shares with, and whether a person mentioned can open the place, are read from the authorization
 * service as the directory itself, an administrator of nobody: what that tells is only who, never what.
 */

export interface PeopleOptions {
  /** A dictionary's full reading of Chinese names. */
  pinyin?: PinyinReader;
  /** The authorization service, once it has started: it needs this module first, so it is asked late. */
  authorization?: () => Authorization | undefined;
  localization?: () => LocalizationService | undefined;
}

const SEARCH_LIMIT = 10;
const DIRECTORY_READER = { id: "organization", name: "Directory", kind: "system" } as const;

const base = { version: 1, module: "organization", execution: "inline", openWorld: false, kind: "query", effect: "none", idempotent: true } as const;
const everywhere = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] } } as const;
const resourceSchema: JsonSchema = {
  type: "object", required: ["type", "id"], additionalProperties: false,
  description: "The place, such as a document: its people come first, and each person's card says whether they can open it.",
  properties: { type: { type: "string", description: "Such as drive.file." }, id: { type: "string" } },
};
const entrySchema: JsonSchema = {
  type: "object", required: ["kind", "id", "name", "reason"],
  properties: {
    kind: { enum: [...personKinds] }, id: { type: "string" }, name: { type: "string" }, email: { type: "string" }, picture: { type: "string" },
    guest: { type: "boolean" }, of: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
    reason: { enum: ["place", "recent", "directory"], description: "In the place asked about, worked with lately, or from the directory." },
  },
};
const cardSchema: JsonSchema = {
  type: "object", required: ["kind", "id", "name"],
  properties: {
    kind: { enum: [...personKinds] }, id: { type: "string" }, name: { type: "string" }, email: { type: "string" }, picture: { type: "string" },
    guest: { type: "boolean" }, of: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
    groups: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } } },
    timeZone: { type: "string", description: "Their time zone, for their local time." },
    availability: { enum: ["free", "busy", "out"] },
    canOpen: { type: "boolean", description: "With a resource: whether they can open it now." },
  },
};

/** The forms a name is found by, kept per name: working them out is the costly part of a search. */
function formsCache(pinyin?: PinyinReader) {
  const kept = new Map<string, string[]>();
  return (name: string, extra: (string | undefined)[], surname: boolean) => {
    const key = `${surname ? "p" : "g"}\u0000${name}`;
    let forms = kept.get(key);
    if (!forms) {
      forms = readingsOf(name, { pinyin, surname });
      if (kept.size > 50_000) kept.clear();
      kept.set(key, forms);
    }
    const more = extra.filter((value): value is string => Boolean(value)).flatMap((value) => [value.toLowerCase(), value.toLowerCase().split("@")[0]]);
    return more.length ? [...forms, ...more] : forms;
  };
}

export function peopleCapabilities(repository: OrganizationRepository, options: PeopleOptions = {}): Capability[] {
  const forms = formsCache(options.pinyin);
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability =>
    ({ definition, run: run as Capability["run"] });

  /** The directory reading the access lists, as an administrator of nobody's content. */
  const reader = (context: ExecutionContext): ExecutionContext =>
    ({ workspace: context.workspace, role: "admin", actor: DIRECTORY_READER, scopes: ["read"], channel: context.channel, requestId: context.requestId });
  const asPerson = (context: ExecutionContext, member: Member): ExecutionContext =>
    ({ workspace: context.workspace, role: member.role, actor: { id: member.userId, name: member.name, kind: "person" }, scopes: ["read"], channel: context.channel, requestId: randomUUID() });

  /** Every person a group holds, however deep. */
  async function peopleIn(workspace: string, group: string, seen = new Set<string>()): Promise<string[]> {
    if (seen.has(group)) return [];
    seen.add(group);
    const found: string[] = [];
    for (const member of await repository.groupMembers(workspace, group)) {
      if (member.kind === "user") found.push(member.id);
      else found.push(...await peopleIn(workspace, member.id, seen));
    }
    return found;
  }
  /** Who has a resource: its owner and the people granted it, directly or through a group. */
  async function peopleOf(context: ExecutionContext, resource: ResourceRef): Promise<string[]> {
    const authorization = options.authorization?.();
    if (!authorization) return [];
    const list = await authorization.administer(reader(context), resource).catch(() => undefined);
    if (!list) return [];
    const found = [list.owner];
    for (const grant of list.grants) {
      if (grant.subject.kind === "user") found.push(grant.subject.id);
      else if (grant.subject.kind === "group") found.push(...await peopleIn(context.workspace, grant.subject.id));
    }
    return found.filter(Boolean);
  }
  /** Whom a guest may find (PEO-001): themselves and the people of the documents shared with them. */
  async function circleOf(context: ExecutionContext): Promise<Set<string>> {
    const circle = new Set([context.actor.id]);
    const authorization = options.authorization?.();
    if (!authorization) return circle;
    const files = await authorization.sharedWith(context, "drive.file").catch(() => [] as string[]);
    for (const id of files.slice(0, 500)) {
      for (const person of await peopleOf(context, { workspace: context.workspace, type: "drive.file", id })) circle.add(person);
    }
    return circle;
  }
  /** The people of a place the caller may read; nothing of one they may not. */
  async function placeOf(context: ExecutionContext, resource: { type: string; id: string } | undefined): Promise<string[]> {
    const authorization = options.authorization?.();
    if (!resource || !authorization) return [];
    const ref = { workspace: context.workspace, ...resource };
    try { await authorization.check(context, ref, "read"); } catch { return []; }
    return peopleOf(context, ref);
  }
  const findable = async (context: ExecutionContext) => {
    const members = (await repository.members(context.workspace)).filter((member) => member.state === "active");
    if (context.role !== "guest") return { members, groups: true };
    const circle = await circleOf(context);
    return { members: members.filter((member) => circle.has(member.userId)), groups: false };
  };

  return [
    capability<{ query?: string; near?: string[]; resource?: { type: string; id: string }; kinds?: PersonKind[]; limit?: number }>({
      ...base, ...everywhere, id: "organization.people.search",
      description: "Finds people and groups of the organization for a picker or an @ mention (PEO-001, PEO-003): by name, by address, and for Chinese, Japanese and Korean names by their readings and initial letters, such as zhangwei or zw. The people of the place come first (`near`, or the people of `resource`), then those the caller worked with lately, then the directory, sorted by the caller's language; each says why it comes where it does. A member finds the organization; a guest finds only the people they share a document with, and no groups. An empty query answers the place's and recent people.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          query: { type: "string", maxLength: 128, description: "What was typed after @, or into the picker." },
          near: { type: "array", maxItems: 200, items: { type: "string" }, description: "The user ids of the people already in the place, such as a conversation's." },
          resource: resourceSchema,
          kinds: { type: "array", items: { enum: [...personKinds] }, description: "The kinds to offer; people and groups when left out." },
          limit: { type: "integer", minimum: 1, maximum: 50, description: `How many to answer; ${SEARCH_LIMIT} when left out.` },
        },
      },
      output: { type: "array", items: entrySchema },
    }, async ({ query = "", near = [], resource, kinds = ["person", "group"], limit = SEARCH_LIMIT }, context) => {
      const { members, groups } = await findable(context);
      const place = new Set([...near, ...await placeOf(context, resource)]);
      const recent = new Map((await repository.recent(context.workspace, context.actor.id, 50)).map((entry, index) => [`${entry.kind}:${entry.id}`, index]));
      const wanted = query.trim();
      const order = nameOrder(context.localization?.uiLocale ?? "en-US");
      const found: (DirectoryEntry & { rank: number })[] = [];
      const reasonOf = (kind: PersonKind, id: string): { reason: DirectoryReason; rank: number } => place.has(id) && kind === "person" ? { reason: "place", rank: 0 }
        : recent.has(`${kind}:${id}`) ? { reason: "recent", rank: 1 + recent.get(`${kind}:${id}`)! / 100 } : { reason: "directory", rank: 2 };
      if (kinds.includes("person")) {
        for (const member of members) {
          if (wanted && !matchesReading(wanted, forms(member.name, [member.email], true))) continue;
          const { reason, rank } = reasonOf("person", member.userId);
          found.push({
            kind: "person", id: member.userId, name: member.name, ...(member.email ? { email: member.email } : {}), ...(member.picture ? { picture: member.picture } : {}),
            ...(member.role === "guest" ? { guest: true } : {}), reason, rank,
          });
        }
      }
      if (groups && kinds.includes("group")) {
        for (const group of await repository.groups(context.workspace)) {
          if (wanted && !matchesReading(wanted, forms(group.name, [group.email], false))) continue;
          const { reason, rank } = reasonOf("group", group.id);
          found.push({ kind: "group", id: group.id, name: group.name, ...(group.email ? { email: group.email } : {}), reason, rank });
        }
      }
      // The place's people by name, then the recent ones the newest first, then the directory by name.
      const tier = (entry: { reason: DirectoryReason }) => entry.reason === "place" ? 0 : entry.reason === "recent" ? 1 : 2;
      return found.sort((left, right) => tier(left) - tier(right) || (tier(left) === 1 ? left.rank - right.rank : 0)
        || order(left.name, right.name) || left.id.localeCompare(right.id))
        .slice(0, limit).map(({ rank: _rank, ...entry }) => entry);
    }),
    capability<{ ids: string[]; resource?: { type: string; id: string } }>({
      ...base, ...everywhere, id: "organization.people.get",
      description: "The person card of each of these people or groups (PEO-002), as far as the caller may find them: name, address, picture, whether a guest, their groups, their time zone for their local time; with a resource, whether each can open it now, so that whoever mentions them is told before sending (PEO-005). Someone the caller may not find is left out. Takes up to 100 ids.",
      input: {
        type: "object", required: ["ids"], additionalProperties: false,
        properties: { ids: { type: "array", minItems: 1, maxItems: 100, items: { type: "string" }, description: "User or group ids." }, resource: resourceSchema },
      },
      output: { type: "array", items: cardSchema },
    }, async ({ ids, resource }, context) => {
      const { members, groups } = await findable(context);
      const byId = new Map(members.map((member) => [member.userId, member]));
      const allGroups = groups ? await repository.groups(context.workspace) : [];
      const groupName = new Map(allGroups.map((group) => [group.id, group.name]));
      const authorization = options.authorization?.();
      const localization = options.localization?.();
      // Whether people can open the place is asked only of a place the caller can open.
      let place: ResourceRef | undefined;
      if (resource && authorization) {
        const ref = { workspace: context.workspace, ...resource };
        place = await authorization.check(context, ref, "read").then(() => ref, () => undefined);
        if (!place) throw new WorkspaceError("not_found", "There is no such file, or it has not been shared with you.");
      }
      const cards: PersonCardData[] = [];
      for (const id of [...new Set(ids)]) {
        const member = byId.get(id);
        if (member) {
          const card: PersonCardData = {
            kind: "person", id, name: member.name, ...(member.email ? { email: member.email } : {}), ...(member.picture ? { picture: member.picture } : {}),
            ...(member.role === "guest" ? { guest: true } : {}),
          };
          if (groups) card.groups = (await repository.groupsOf(context.workspace, id)).filter((group) => groupName.has(group)).map((group) => ({ id: group, name: groupName.get(group)! }));
          const zone = await localization?.resolve({ workspace: context.workspace, user: id }).then((found) => found.timeZone, () => undefined);
          if (zone) card.timeZone = zone;
          if (place && authorization) card.canOpen = await authorization.check(asPerson(context, member), place, "read").then(() => true, () => false);
          cards.push(card);
          continue;
        }
        const group = allGroups.find((entry) => entry.id === id);
        if (group) cards.push({ kind: "group", id, name: group.name, ...(group.email ? { email: group.email } : {}) });
      }
      return cards;
    }),
  ];
}
