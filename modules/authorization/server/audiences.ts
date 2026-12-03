import { createHash, randomUUID } from "node:crypto";
import { AUDIENCE_DEFAULTS, type Audience, type AudiencePlaceType, type AudiencePrincipal, type AudienceReason, type AudienceVerdict } from "@open-workspace/core/audience";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AudienceReader, Audiences, AudienceSource } from "@open-workspace/server-core/audiences";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { AudienceReads } from "./service.ts";

/*
 * The audience service (AX2; requirements-agent-host, AGH-010 to AGH-013; docs/design/agent-host.md, section 9): who
 * is present in a shared place, and whether every one of them may read a source. It is here because the question is
 * the authorization service's own, asked for many people at once: it imports no domain, the module that owns a place
 * says who is present, and the module that owns a kind of source says who may read it.
 *
 * - Who decides: the reader the source's module registered for its kind, by that module's own rules, and for a kind
 *   without one the authorization service, where a module registered how the kind is placed. Where both are there,
 *   as for Drive's files, the placement says once what is gone or protected and the reader answers for each person.
 * - Everything that cannot be answered is a refusal: a place nobody answers for has no audience, and a source of a
 *   kind nobody checks, of another organization, asked for an audience this service did not read, for someone present
 *   who is no member now, or for more people than the bound, is not readable. A verdict carries the kind of reason and
 *   nothing else: no person, no count, no name of the source beyond the reference that was asked about.
 * - A check is made as each person present, in a context of this service's own that is handed to the authorization
 *   service or to the source's reader and to nobody else. A guest is a principal like the others; the role checked
 *   with is the one the organization has for them now, not the one the place's module remembered.
 * - An audience is as it was when it was read. Its revision is made here, from the place's own and from everyone in
 *   it with their role, so that it differs whenever the people differ even where a place's module forgot to change
 *   its own. An audience older than the reuse time is read again before it is checked for, and where the people are
 *   no longer the same nothing is readable for it: the caller reads the audience again (AGH-011).
 * - What was found for an audience is used again for the reuse time while its revision stays: the check immediately
 *   before an answer is given then costs one reading of who is present, and the full check only when someone joined
 *   or left or the time has passed.
 */

export interface AudienceLimits {
  /** The most sources one check answers for; those after are not readable. */
  candidates: number;
  /** How long an audience read once, and what was found for it, is used while its revision stays, in seconds. */
  seconds: number;
  /** The most people an audience is checked for; with more, nothing is readable. */
  principals: number;
}

export interface AudiencesOptions {
  authorization: Pick<Authorization, "protectedAmong"> & AudienceReads;
  /** The roles of these people who are active members of the organization now. Absent where there are no accounts: the place's own roles stand. */
  roles?(workspace: string, users: string[]): Promise<Map<string, WorkspaceRole>>;
  limits?(workspace: string): Promise<AudienceLimits>;
  now?(): number;
}

/** What is known of an audience this service handed out. */
interface Read {
  place: ResourceRef;
  at: number;
  /** Someone present is no active member of the organization now: nothing is readable for them. */
  strangers: boolean;
}

interface Kept { readable: boolean; reason?: AudienceReason; at: number }

/** The most verdicts kept for reuse in one process; the oldest go first. */
const KEPT = 20_000;

const keyOf = (resource: ResourceRef) => JSON.stringify([resource.workspace, resource.type, resource.id, resource.source?.connection, resource.source?.id]);

export function createAudiences(options: AudiencesOptions): Audiences {
  const now = options.now ?? Date.now;
  const limits = async (workspace: string): Promise<AudienceLimits> => options.limits ? options.limits(workspace) : { ...AUDIENCE_DEFAULTS };
  const sources = new Map<AudiencePlaceType, AudienceSource>();
  const readers = new Map<string, AudienceReader>();
  const read = new WeakMap<Audience, Read>();
  const kept = new Map<string, Kept>();

  /** The context one person present is checked as. It leaves this file only as an argument of a check. */
  const contextOf = (workspace: string, principal: AudiencePrincipal): ExecutionContext => ({
    workspace, role: principal.role, actor: { id: principal.id, name: principal.id, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID(),
  });

  async function present(place: ResourceRef): Promise<Audience | undefined> {
    const source = sources.get(place.type as AudiencePlaceType);
    // A place in another system is nobody's here.
    if (!source || place.source) return undefined;
    const found = await source.present(place.workspace, place.id);
    if (!found) return undefined;
    if (found.workspace !== place.workspace || found.place.type !== place.type || found.place.id !== place.id) throw new Error(`The audience of ${place.type} was answered for another place.`);
    const listed = new Map(found.principals.map((principal) => [principal.id, principal]));
    const current = options.roles ? await options.roles(place.workspace, [...listed.keys()]) : undefined;
    let strangers = false;
    const principals = [...listed.values()].map((principal): AudiencePrincipal => {
      const role = current ? current.get(principal.id) : principal.role;
      if (!role) strangers = true;
      return { id: principal.id, role: role ?? principal.role };
    }).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    const revision = createHash("sha256").update(JSON.stringify([place.workspace, place.type, place.id, found.revision, principals.map(({ id, role }) => [id, role])])).digest("base64url");
    const audience: Audience = { workspace: place.workspace, place: { type: found.place.type, id: place.id }, revision, principals };
    Object.freeze(audience.principals);
    Object.freeze(audience);
    read.set(audience, { place: { workspace: place.workspace, type: place.type, id: place.id }, at: now(), strangers });
    return audience;
  }

  function remember(key: string, verdict: Kept) {
    kept.delete(key);
    kept.set(key, verdict);
    if (kept.size <= KEPT) return;
    for (const entry of kept.keys()) {
      kept.delete(entry);
      if (kept.size <= KEPT) break;
    }
  }

  /** For each of these resources of one type, why not everyone may read it, or nothing when everyone may. */
  async function decide(audience: Audience, type: string, resources: ResourceRef[], mode: "candidate" | undefined): Promise<Map<string, AudienceReason | undefined>> {
    const answers = new Map<string, AudienceReason | undefined>();
    const reader = readers.get(type);
    // A kind nobody decides is never asked about: not readable.
    if (!reader && !options.authorization.resolves(type)) {
      for (const resource of resources) answers.set(keyOf(resource), "unreadable");
      return answers;
    }
    let open = resources;
    /** What the first person present was found to read where this service decides, so that it is asked once. */
    let first: Set<string> | undefined;
    if (options.authorization.resolves(type) && audience.principals.length) {
      // Where a resource is placed says whether it is there at all and whether it is protected. That is so for
      // everyone, so it is said once, by its kind, before any person is asked about it.
      const found = await options.authorization.readableAmong(contextOf(audience.workspace, audience.principals[0]), type, open.filter((resource) => !resource.source).map((resource) => resource.id)).catch((error: unknown) => {
        if (!isWorkspaceError(error)) throw error;
        return undefined;
      });
      const shielded = found ? await options.authorization.protectedAmong?.(audience.workspace, type, found.placements) ?? new Set<string>() : new Set<string>();
      for (const resource of open) {
        if (!found) answers.set(keyOf(resource), "unreadable");
        else if (resource.source || !found.placements.has(resource.id)) answers.set(keyOf(resource), "gone");
        else if (shielded.has(resource.id)) answers.set(keyOf(resource), "protected");
      }
      open = open.filter((resource) => !answers.has(keyOf(resource)));
      first = new Set(found ? open.filter((resource) => found.readable.has(resource.id)).map(keyOf) : []);
    }
    for (const [position, principal] of audience.principals.entries()) {
      if (!open.length) break;
      const context = contextOf(audience.workspace, principal);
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
    of: present,
    async readable(audience, resources, mode) {
      const known = read.get(audience);
      if (!known) throw new Error("An audience is read with `of` before sources are checked for it: one made elsewhere, copied or kept from a list is not checked.");
      const refuse = (reason: AudienceReason) => resources.map((resource): AudienceVerdict => ({ resource, readable: false, reason }));
      const limit = await limits(audience.workspace);
      const at = now();
      if (at - known.at > limit.seconds * 1000) {
        // Read too long ago to answer for who is present: the people are read again, and the answer stands only if they are the same.
        const current = await present(known.place);
        if (!current || current.revision !== audience.revision) return refuse("unreadable");
        known.at = read.get(current)!.at;
        known.strangers = read.get(current)!.strangers;
      }
      if (!audience.principals.length) return refuse("empty");
      if (audience.principals.length > limit.principals || known.strangers) return refuse("unreadable");

      const prefix = JSON.stringify([audience.workspace, audience.place.type, audience.place.id, audience.revision, mode ?? ""]);
      const verdicts = new Map<string, Kept>();
      const asked = new Map<string, ResourceRef>();
      for (const resource of resources) {
        const key = keyOf(resource);
        if (verdicts.has(key) || asked.has(key)) continue;
        if (resource.workspace !== audience.workspace) { verdicts.set(key, { readable: false, reason: "unreadable", at }); continue; }
        const earlier = kept.get(prefix + key);
        if (earlier && at - earlier.at <= limit.seconds * 1000 && earlier.at <= at) { verdicts.set(key, earlier); continue; }
        // Past the bound nothing is checked, so nothing is readable: the caller cuts its candidates before it asks.
        if (asked.size >= limit.candidates) { verdicts.set(key, { readable: false, reason: "unreadable", at }); continue; }
        asked.set(key, resource);
      }
      const types = new Map<string, ResourceRef[]>();
      for (const resource of asked.values()) types.set(resource.type, [...types.get(resource.type) ?? [], resource]);
      for (const [type, group] of types) {
        const answers = await decide(audience, type, group, mode);
        for (const resource of group) {
          const reason = answers.get(keyOf(resource));
          const verdict: Kept = reason ? { readable: false, reason, at } : { readable: true, at };
          verdicts.set(keyOf(resource), verdict);
          remember(prefix + keyOf(resource), verdict);
        }
      }
      return resources.map((resource): AudienceVerdict => {
        const verdict = verdicts.get(keyOf(resource))!;
        return { resource, readable: verdict.readable, ...(verdict.reason ? { reason: verdict.reason } : {}) };
      });
    },
  };
}
