import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { AUDIENCE_DEFAULTS, type Audience, type AudiencePlaceType, type AudiencePrincipal, type AudienceReason, type AudienceVerdict } from "@open-workspace/core/audience";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { groupAdminEvents } from "@open-workspace/core/group-administration";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AudienceReader, Audiences, AudienceSource } from "@open-workspace/server-core/audiences";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import type { AudienceReads } from "./service.ts";

/*
 * The audience service (AX2; requirements-agent-host, AGH-010 to AGH-013; docs/design/agent-host.md, section 9): who
 * is present in a shared place, and whether every one of them may read a source. It is here because the question is
 * the authorization service's own, asked for many people at once: it imports no domain, the module that owns a place
 * says who is present, and the module that owns a kind of source says who may read it.
 *
 * - Who decides: the reader the source's module registered for its kind, by that module's own rules, and for a kind
 *   without one the authorization service, where a module registered how the kind is placed. Where a kind is placed,
 *   the placement says once, before any person is asked, what is gone or protected.
 * - Everything that cannot be answered is a refusal: a place nobody answers for has no audience, and a source of a
 *   kind nobody checks, of another organization, beyond the bound on sources, for someone present who is no member
 *   now, or for more people than the bound, is not readable. A verdict carries the kind of reason and nothing else:
 *   no person, no count, no name of the source beyond the reference that was asked about. The reasons are for the
 *   calling module to choose what it says; they never reach a person. `gone` and `protected` are read from the
 *   placement as the first person present finds it, which can only make a source unreadable, never readable.
 * - A check is made as each person present, in a context of this service's own that is handed to the authorization
 *   service or to the source's reader and to nobody else. A guest is a principal like the others; the role checked
 *   with is the one the organization has for them now, not the one the place's module remembered.
 * - Who is present is read again for every check, from the place's module (AGH-011). The audience a caller holds only
 *   names the people its answer was made for: where those are no longer the people present, nothing is readable for
 *   it and the caller reads the audience again. What is decided is decided from the service's own copy of the people
 *   read now, never from the object the caller passes back, which it could have changed.
 * - Its revision is a keyed hash of the place's own revision and of everyone in it with their role: different
 *   whenever the people differ, the same on every machine of the deployment, and no confirmation of a guess at who
 *   is present to someone without the deployment's key.
 * - What was found for an audience is used again for at most five seconds while its revision stays, so the check
 *   immediately before an answer is given costs one reading of who is present. It is forgotten in this process when
 *   it hears that access, a file, a shared drive, a message, a membership, a group's administrators or what is indexed
 *   changed, and everywhere when the bus resumes after missing events; a check that was running then keeps nothing of
 *   what it found. On other machines the five seconds bound it.
 */

export interface AudienceLimits {
  /** The most sources one check answers for, cached or not; those after are not readable. */
  candidates: number;
  /** How long what was found for an audience is used again while its revision stays, in seconds; at most five. */
  seconds: number;
  /** The most people an audience is checked for; with more, nothing is readable. */
  principals: number;
}

export interface AudiencesOptions {
  authorization: Pick<Authorization, "protectedAmong"> & AudienceReads;
  /** The roles of these people who are active members of the organization now. Absent where there are no accounts: the place's own roles stand. */
  roles?(workspace: string, users: string[]): Promise<Map<string, WorkspaceRole>>;
  limits?(workspace: string): Promise<AudienceLimits>;
  /**
   * The key the revision is made with, derived from the deployment's secret and read once. Machines that do not share
   * the secret make different revisions for the same people, so an answer checked on one is refused on another: they
   * fail closed. Absent, a key of this process's own: revisions then hold in one process only.
   */
  key?(): Buffer;
  /** Where the changes that make kept verdicts wrong are heard, in this process. */
  listen?(listener: (event: EventEnvelope) => void): () => void;
  /** Told when events committed on other machines may not have been heard: everything kept is then forgotten. */
  missed?(listener: (since: number) => void): () => void;
  now?(): number;
}

/** The longest that what was found is used again, whatever is configured: a change of access is obeyed within it everywhere. */
export const AUDIENCE_REUSE_SECONDS = 5;

/** The events after which nothing kept for an organization is used again: who may read what may have changed. */
export const audienceChanges = [
  "authorization.access.changed", "authorization.protection.changed",
  "files.file.changed", "files.file.deleted", "files.file.transferred",
  "drive.drive.changed", "drive.drive.member.removed",
  "chat.message.removed", "chat.member.added", "chat.member.changed", "chat.member.removed", "chat.conversation.changed", "chat.conversation.deleted",
  "organization.member.changed", ...Object.values(groupAdminEvents).map((event) => event.type),
  "knowledge.indexing.changed",
] as const;

/** What the service knows of an audience it handed out: its own copy, never the caller's object. */
interface Read {
  place: ResourceRef;
  revision: string;
  principals: readonly AudiencePrincipal[];
  /** Someone present is no active member of the organization now: nothing is readable for them. */
  strangers: boolean;
}

interface Kept { readable: boolean; reason?: AudienceReason; at: number }

/** The most verdicts kept for reuse for one organization in one process; the oldest go first. */
const KEPT = 20_000;

const keyOf = (resource: ResourceRef) => JSON.stringify([resource.workspace, resource.type, resource.id, resource.source?.connection, resource.source?.id]);

export function createAudiences(options: AudiencesOptions): Audiences & { close(): void } {
  const now = options.now ?? Date.now;
  const limits = async (workspace: string): Promise<AudienceLimits> => {
    const set = options.limits ? await options.limits(workspace) : { ...AUDIENCE_DEFAULTS };
    return { ...set, seconds: Math.max(0, Math.min(AUDIENCE_REUSE_SECONDS, set.seconds)), principals: Math.min(AUDIENCE_DEFAULTS.principals, set.principals) };
  };
  const ownKey = randomBytes(32);
  let known: Buffer | undefined;
  const key = () => known ??= options.key ? options.key() : ownKey;
  const sources = new Map<AudiencePlaceType, AudienceSource>();
  const readers = new Map<string, AudienceReader>();
  const read = new WeakMap<Audience, Read>();
  const kept = new Map<string, Map<string, Kept>>();
  const changes = new Set<string>(audienceChanges);
  /**
   * How many changes each organization has heard. A check that was in flight when one was heard does not keep what it
   * found, which may be from before the change: it captures the count when it starts and keeps nothing if it moved.
   */
  const heard = new Map<string, number>();
  /** Moved when the bus resumed after missing events, for every organization at once. */
  let epoch = 0;
  const forget = (workspace: string) => {
    kept.delete(workspace);
    heard.set(workspace, (heard.get(workspace) ?? 0) + 1);
  };
  const stop = options.listen?.((event) => { if (changes.has(event.type)) forget(event.workspace); });
  // Where the bus was down, any change on another machine may have gone unheard: nothing kept is trusted, and every
  // check running then keeps nothing.
  const stopMissed = options.missed?.(() => {
    for (const workspace of new Set([...kept.keys(), ...heard.keys()])) forget(workspace);
    epoch++;
  });

  /** The context one person present is checked as. It leaves this file only as an argument of a check. */
  const contextOf = (workspace: string, principal: AudiencePrincipal): ExecutionContext => ({
    workspace, role: principal.role, actor: { id: principal.id, name: principal.id, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID(),
  });

  /** Who is present now, with the service's own copy beside the audience handed out. */
  async function present(place: ResourceRef): Promise<{ audience: Audience; known: Read } | undefined> {
    const source = sources.get(place.type as AudiencePlaceType);
    // A place in another system is nobody's here.
    if (!source || place.source) return undefined;
    const found = await source.present(place.workspace, place.id);
    if (!found) return undefined;
    if (found.workspace !== place.workspace || found.place.type !== place.type || found.place.id !== place.id) throw new Error(`The audience of ${place.type} was answered for another place.`);
    const listed = new Map(found.principals.map((principal) => [principal.id, principal.role]));
    const current = options.roles ? await options.roles(place.workspace, [...listed.keys()]) : undefined;
    let strangers = false;
    const principals = [...listed].map(([id, listedRole]): AudiencePrincipal => {
      const role = current ? current.get(id) : listedRole;
      if (!role) strangers = true;
      return { id, role: role ?? "guest" };
    }).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    const revision = createHmac("sha256", key()).update("workspace.audience v1\n" + JSON.stringify([place.workspace, place.type, place.id, found.revision, principals.map(({ id, role }) => [id, role]), strangers])).digest("base64url");
    const known: Read = { place: { workspace: place.workspace, type: place.type, id: place.id }, revision, principals: Object.freeze(principals.map((principal) => Object.freeze({ ...principal }))), strangers };
    const audience: Audience = Object.freeze({
      workspace: place.workspace, place: Object.freeze({ type: found.place.type, id: place.id }), revision,
      principals: Object.freeze(principals.map((principal) => Object.freeze({ ...principal }))) as AudiencePrincipal[],
    });
    read.set(audience, known);
    return { audience, known };
  }

  function remember(workspace: string, key: string, verdict: Kept) {
    let mine = kept.get(workspace);
    if (!mine) kept.set(workspace, mine = new Map());
    mine.delete(key);
    mine.set(key, verdict);
    if (mine.size <= KEPT) return;
    for (const entry of mine.keys()) {
      mine.delete(entry);
      if (mine.size <= KEPT) break;
    }
  }

  /** For each of these resources of one type, why not everyone may read it, or nothing when everyone may. */
  async function decide(workspace: string, principals: readonly AudiencePrincipal[], type: string, resources: ResourceRef[], mode: "candidate" | undefined): Promise<Map<string, AudienceReason | undefined>> {
    const answers = new Map<string, AudienceReason | undefined>();
    const reader = readers.get(type);
    const placed = options.authorization.resolves(type);
    // A kind nobody decides is never asked about: not readable.
    if (!reader && !placed) {
      for (const resource of resources) answers.set(keyOf(resource), "unreadable");
      return answers;
    }
    let open = resources;
    /** What the first person present was found to read, where this service decides alone, so that they are asked once. */
    let first: Set<string> | undefined;
    if (placed) {
      // Where a resource is placed says whether it is there at all and whether it is protected. That is so for
      // everyone, so it is said once, by its kind, before any person is asked about it. Where a reader decides, the
      // placement alone is read; where this service does, the first person's reading comes with it.
      const ids = open.filter((resource) => !resource.source).map((resource) => resource.id);
      const asFirst = contextOf(workspace, principals[0]);
      let placements: Map<string, Placement> | undefined;
      try {
        if (reader) placements = await options.authorization.placementsOf(asFirst, type, ids);
        else {
          const found = await options.authorization.readableAmong(asFirst, type, ids);
          placements = found?.placements;
          if (found) first = new Set(open.filter((resource) => found.readable.has(resource.id)).map(keyOf));
        }
      } catch (error) {
        if (!isWorkspaceError(error)) throw error;
      }
      const shielded = placements ? await options.authorization.protectedAmong?.(workspace, type, placements) ?? new Set<string>() : new Set<string>();
      for (const resource of open) {
        if (!placements) answers.set(keyOf(resource), "unreadable");
        else if (resource.source || !placements.has(resource.id)) answers.set(keyOf(resource), "gone");
        else if (shielded.has(resource.id)) answers.set(keyOf(resource), "protected");
      }
      open = open.filter((resource) => !answers.has(keyOf(resource)));
    }
    for (const [position, principal] of principals.entries()) {
      if (!open.length) break;
      const context = contextOf(workspace, principal);
      let allowed: Set<string>;
      if (reader) {
        // The module that owns the kind decides, by its own rules, for this person.
        let answered: readonly boolean[];
        try { answered = await reader.reads(context, open, mode); } catch (error) {
          // A refusal is an answer; anything else is a fault the caller is told of, and nothing is used meanwhile.
          if (!isWorkspaceError(error)) throw error;
          answered = open.map(() => false);
        }
        if (answered.length !== open.length) throw new Error(`The reader of ${type} answered for ${answered.length} of ${open.length} resources.`);
        allowed = new Set(open.filter((_resource, at) => answered[at] === true).map(keyOf));
      } else if (position === 0 && first) {
        allowed = first;
      } else {
        const found = await options.authorization.readableAmong(context, type, open.map((resource) => resource.id)).catch((error: unknown) => {
          if (!isWorkspaceError(error)) throw error;
          return undefined;
        });
        allowed = new Set(found ? open.filter((resource) => found.readable.has(resource.id)).map(keyOf) : []);
      }
      // Whoever cannot read ends the question for that source: the others are not asked, and nobody is named.
      const still: ResourceRef[] = [];
      for (const resource of open) {
        if (allowed.has(keyOf(resource))) still.push(resource);
        else answers.set(keyOf(resource), "unreadable");
      }
      open = still;
    }
    // Everyone was asked and nobody refused.
    for (const resource of open) answers.set(keyOf(resource), undefined);
    return answers;
  }

  return {
    register(source) {
      if (sources.has(source.place)) throw new Error(`Two modules say who is present in ${source.place}.`);
      sources.set(source.place, source);
    },
    registerReader(reader) {
      if (readers.has(reader.type)) throw new Error(`Two modules say who may read ${reader.type}.`);
      readers.set(reader.type, reader);
    },
    async of(place) {
      return (await present(place))?.audience;
    },
    async readable(audience, resources, mode) {
      const held = read.get(audience);
      // Captured before anything is read, so that a change heard while this check runs keeps its answers from being kept.
      const before = held ? heard.get(held.place.workspace) ?? 0 : 0, since = epoch;
      if (!held) throw new Error("An audience is read with `of` before sources are checked for it: one made elsewhere, copied or kept from a list is not checked.");
      const refuse = (reason: AudienceReason) => resources.map((resource): AudienceVerdict => ({ resource, readable: false, reason }));
      // Who is present is read again for every check: the people the caller's answer was made for must be those present now.
      const current = await present(held.place);
      if (!current || current.known.revision !== held.revision) return refuse("unreadable");
      const { known } = current;
      const workspace = known.place.workspace;
      const limit = await limits(workspace);
      if (!known.principals.length) return refuse("empty");
      if (known.principals.length > limit.principals || known.strangers) return refuse("unreadable");

      const at = now();
      const prefix = JSON.stringify([known.place.type, known.place.id, known.revision, mode ?? ""]);
      const mine = kept.get(workspace);
      const verdicts = new Map<string, Kept>();
      const asked = new Map<string, ResourceRef>();
      let counted = 0;
      for (const resource of resources) {
        const key = keyOf(resource);
        if (verdicts.has(key) || asked.has(key)) continue;
        // Past the bound nothing is answered, kept or not: the caller cuts its candidates before it asks.
        if (counted++ >= limit.candidates) { verdicts.set(key, { readable: false, reason: "unreadable", at }); continue; }
        if (resource.workspace !== workspace) { verdicts.set(key, { readable: false, reason: "unreadable", at }); continue; }
        const earlier = mine?.get(prefix + key);
        if (earlier && earlier.at <= at && at - earlier.at <= limit.seconds * 1000) { verdicts.set(key, earlier); continue; }
        asked.set(key, resource);
      }
      const types = new Map<string, ResourceRef[]>();
      for (const resource of asked.values()) types.set(resource.type, [...types.get(resource.type) ?? [], resource]);
      for (const [type, group] of types) {
        const answers = await decide(workspace, known.principals, type, group, mode);
        for (const resource of group) {
          const reason = answers.get(keyOf(resource));
          const verdict: Kept = reason ? { readable: false, reason, at } : { readable: true, at };
          verdicts.set(keyOf(resource), verdict);
          if (limit.seconds > 0 && (heard.get(workspace) ?? 0) === before && epoch === since) remember(workspace, prefix + keyOf(resource), verdict);
        }
      }
      return resources.map((resource): AudienceVerdict => {
        const verdict = verdicts.get(keyOf(resource))!;
        return { resource, readable: verdict.readable, ...(verdict.reason ? { reason: verdict.reason } : {}) };
      });
    },
    close() { stop?.(); stopMissed?.(); },
  };
}
