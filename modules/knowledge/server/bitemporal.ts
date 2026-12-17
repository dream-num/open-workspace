import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  knowledgeBitemporalCapabilities,
  type BitemporalFact,
  type BitemporalFactSource,
  type ConflictListInput,
  type ConflictListResult,
  type ConflictResolveInput,
  type ConflictResolveResult,
  type FactHistoryInput,
  type FactHistoryResult,
  type FactRecordInput,
  type FactRecordResult,
  type FactsListInput,
  type FactsListResult,
  type KnowledgeConflict,
  type KnowledgePersonEraseInput,
  type KnowledgePersonEraseResult,
  type TemporalPoint,
} from "@open-workspace/core/knowledge";
import { administers, type WorkspaceRole } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import { stripAdminPrivilege, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { IndexedSource, KnowledgeErasurePort } from "@open-workspace/server-core/knowledge";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { entityOf } from "./ontology.ts";
import type { KnowledgeRepository, StoredBitemporalFact, StoredKnowledgeConflict } from "./repository.ts";

/*
 * Bitemporal Knowledge Engine (BP68; Requirement U.1 – U.6).
 *
 * - Valid time (`validFrom`, `validTo`): when the fact was true in the world.
 *   Derived from source timestamps or explicit temporal expressions in text, falling back to document version date.
 * - Record time (`recordedAt`, `supersededAt`): when the workspace knew the fact (always workspace clock `now()`).
 *   Corrections NEVER overwrite: they close `supersededAt` on the prior version and insert a new version.
 * - Access (U.4; ADR 0081): ALWAYS checked at query time against the caller's CURRENT access to underlying sources.
 * - Conflicts (U.5): differing values from distinct sources over overlapping valid time keep BOTH facts
 *   (`inConflict: true`), raise one `knowledge_conflicts` review item assigned to the KG3 entity type owner
 *   (or knowledge administrators), emit `knowledge.conflict.raised`, and deliver a Part K P2 attention item.
 * - Erasure (U.6): physically deletes EVERY bitemporal version of facts about/attributed to a person and writes
 *   a content-free audit record.
 */

export const MISSING_HISTORICAL_VERSION_REASON = "The document version for that date is no longer retained.";

const MONTHS: Readonly<Record<string, number>> = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

const DAY_MS = 86_400_000;
const STRICT_ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

const DATE_TOKEN = "(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}\\s+(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\\s+\\d{4}|(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\\s+\\d{1,2},?\\s+\\d{4}|\\d{4}\\s*年\\s*\\d{1,2}\\s*月\\s*\\d{1,2}\\s*日)";

// Word-bounded module-scope RegExps so words like "Pending" or "Sending" never falsely match "ending" (Finding #11).
const START_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\b(?:effective|starting|beginning|from|as\\s+of)\\s+(?:on\\s+|from\\s+)?(${DATE_TOKEN})`, "i"),
  new RegExp(`(?:自|从|生效日期[：:]?)\\s*(${DATE_TOKEN})\\s*(?:起|生效|开始)?`),
  new RegExp(`(${DATE_TOKEN})\\s*起\\s*(?:生效|执行|实施)`),
];
const INCLUSIVE_END_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\b(?:until|through|ending|expires?\\s+on)\\s+(?:on\\s+)?(${DATE_TOKEN})`, "i"),
  new RegExp(`(?:有效期至|截至|至)\\s*(${DATE_TOKEN})`),
];
const BEFORE_END_PATTERN = new RegExp(`\\b(?:before|prior\\s+to)\\s+(${DATE_TOKEN})`, "i");

function utcDay(year: number, month: number, day: number): number | undefined {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return undefined;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const ms = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
  return ms;
}

/** Parses a strict ISO-8601 date/timestamp string or epoch ms into UTC epoch milliseconds (Finding #12). */
export function parseTemporalPoint(value: TemporalPoint, mode: "start" | "query"): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new WorkspaceError("invalid_input", "Temporal timestamps must be non-negative finite numbers.");
    }
    return Math.trunc(value);
  }
  const trimmed = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const start = utcDay(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
    if (start === undefined) throw new WorkspaceError("invalid_input", `Invalid calendar date "${value}".`);
    return mode === "query" ? start + DAY_MS - 1 : start;
  }
  const isoMatch = STRICT_ISO_DATETIME.exec(trimmed);
  if (!isoMatch || utcDay(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3])) === undefined) {
    throw new WorkspaceError("invalid_input", `Invalid ISO-8601 timestamp "${value}".`);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new WorkspaceError("invalid_input", `Invalid ISO-8601 timestamp "${value}".`);
  }
  return parsed;
}

export interface BitemporalWindow {
  historical: boolean;
  validAt: number;
  knownAt: number;
}

/**
 * Resolves `(asOf, knownAt)` into concrete `(validAt, knownAt)` epoch-ms query coordinates:
 * - Neither set: true now, as known now (`historical = false`).
 * - `asOf` only: true at `asOf`, as known now (`knownAt = now`).
 * - `knownAt` only: believed at `knownAt` and valid at `knownAt`.
 * - Both set: valid at `asOf` AND believed at `knownAt`.
 */
export function resolveBitemporalWindow(input: { asOf?: TemporalPoint; knownAt?: TemporalPoint }, nowMs: number): BitemporalWindow {
  if (input.asOf === undefined && input.knownAt === undefined) {
    return { historical: false, validAt: nowMs, knownAt: nowMs };
  }
  if (input.asOf !== undefined && input.knownAt === undefined) {
    return { historical: true, validAt: parseTemporalPoint(input.asOf, "query"), knownAt: nowMs };
  }
  if (input.asOf === undefined && input.knownAt !== undefined) {
    const k = parseTemporalPoint(input.knownAt, "query");
    return { historical: true, validAt: k, knownAt: k };
  }
  return {
    historical: true,
    validAt: parseTemporalPoint(input.asOf!, "query"),
    knownAt: parseTemporalPoint(input.knownAt!, "query"),
  };
}

function parseNamedDate(raw: string): number | undefined {
  const trimmed = raw.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(trimmed);
  if (iso) return utcDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const dmy = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(trimmed);
  if (dmy) {
    const month = MONTHS[dmy[2].toLowerCase()];
    if (month) return utcDay(Number(dmy[3]), month, Number(dmy[1]));
  }
  const mdy = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(trimmed);
  if (mdy) {
    const month = MONTHS[mdy[1].toLowerCase()];
    if (month) return utcDay(Number(mdy[3]), month, Number(mdy[2]));
  }
  const zh = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/.exec(trimmed);
  if (zh) return utcDay(Number(zh[1]), Number(zh[2]), Number(zh[3]));
  return undefined;
}

/**
 * Extracts explicit valid-time start and optional end dates stated in English or Chinese text
 * (e.g., "effective 1 October 2026", "from 2026-10-01", "自2026年10月1日起", "until 31 December 2026").
 * Falls back to `fallbackValidFrom` (document version date) when no explicit start date is stated.
 */
export function extractTemporalValidity(
  text: string,
  fallbackValidFrom: number,
): { validFrom: number; validTo: number | null; explicitValidFrom: boolean; explicitValidTo: boolean } {
  let validFrom: number | undefined;
  for (const pattern of START_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      const parsed = parseNamedDate(match[1]);
      if (parsed !== undefined) {
        validFrom = parsed;
        break;
      }
    }
  }

  let validTo: number | null = null;
  for (const pattern of INCLUSIVE_END_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      const parsed = parseNamedDate(match[1]);
      if (parsed !== undefined) {
        // Inclusive end calendar day ("until 31 December 2026") becomes exclusive start of next day.
        validTo = parsed + DAY_MS;
        break;
      }
    }
  }
  if (validTo === null) {
    const beforeMatch = BEFORE_END_PATTERN.exec(text);
    if (beforeMatch?.[1]) {
      const parsed = parseNamedDate(beforeMatch[1]);
      if (parsed !== undefined) validTo = parsed;
    }
  }

  const resolvedFrom = validFrom ?? fallbackValidFrom;
  if (validTo !== null && validTo <= resolvedFrom) validTo = null;
  return {
    validFrom: resolvedFrom,
    validTo,
    explicitValidFrom: validFrom !== undefined,
    explicitValidTo: validTo !== null,
  };
}

/** Returns the overlapping half-open valid-time interval `[start, end)` if two intervals intersect, or `undefined`. */
export function validIntervalsOverlap(
  aFrom: number,
  aTo: number | null,
  bFrom: number,
  bTo: number | null,
): { overlapStart: number; overlapEnd: number | null } | undefined {
  const overlapStart = Math.max(aFrom, bFrom);
  const overlapEnd = aTo === null ? bTo : bTo === null ? aTo : Math.min(aTo, bTo);
  if (overlapEnd === null || overlapStart < overlapEnd) {
    return { overlapStart, overlapEnd };
  }
  return undefined;
}

const resourceKeyOf = (ref: ResourceRef) => JSON.stringify([ref.type, ref.id, ref.source?.connection ?? null, ref.source?.id ?? null]);

function normalizeFactValue(fact: Pick<StoredBitemporalFact, "valueText" | "valueJson" | "objectId">): string {
  if (fact.valueText !== undefined && fact.valueText !== null) return fact.valueText.trim().toLowerCase();
  if (fact.valueJson !== undefined) return JSON.stringify(fact.valueJson);
  if (fact.objectId !== undefined) return `entity:${fact.objectId}`;
  return "";
}

function projectFact(stored: StoredBitemporalFact): BitemporalFact {
  const source: BitemporalFactSource = {
    resource: stored.sourceResource,
    module: stored.sourceModule,
    origin: stored.origin,
    ...(stored.confidence !== undefined ? { confidence: stored.confidence } : {}),
    ...(stored.evidence?.quote ? { quote: stored.evidence.quote } : {}),
    ...(stored.evidence?.passage ? { passage: stored.evidence.passage } : {}),
  };
  return {
    id: stored.id,
    factKey: stored.factKey,
    subjectId: stored.subjectId,
    subjectType: stored.subjectType,
    predicate: stored.predicate,
    ...(stored.objectId !== undefined ? { objectId: stored.objectId } : {}),
    ...(stored.objectType !== undefined ? { objectType: stored.objectType } : {}),
    ...(stored.valueText !== undefined ? { value: stored.valueText } : {}),
    ...(stored.valueJson !== undefined ? { valueJson: stored.valueJson } : {}),
    ...(stored.relationId !== undefined ? { relationId: stored.relationId } : {}),
    validFrom: stored.validFrom,
    validTo: stored.validTo,
    recordedAt: stored.recordedAt,
    supersededAt: stored.supersededAt,
    ...(stored.sourceTime !== undefined ? { sourceTime: stored.sourceTime } : {}),
    extracted: stored.extracted,
    ...(stored.confidence !== undefined ? { confidence: stored.confidence } : {}),
    ...(stored.conflictGroupId !== undefined ? { conflictGroupId: stored.conflictGroupId } : {}),
    inConflict: stored.inConflict,
    sources: [source],
  };
}

export interface BitemporalOptions {
  authorization?: Pick<Authorization, "indexTokensFor">;
  eraseIndexedPassages?(workspace: string, ids: string[]): Promise<void>;
  store: KnowledgeRepository;
  sources: ReadonlyMap<string, IndexedSource>;
  off(workspace: string): Promise<ReadonlySet<string>>;
  events: Events;
  audit?: AuditRepository;
  notifications?: Notifications;
  memberships?: Memberships;
  adminPrivileges?: AdminPrivilegeService;
  now: () => number;
}

/** Check current label policy before spending a product grant, even when the index predates a label change. */
export async function readableSourceRevisions(
  source: IndexedSource, reader: ExecutionContext, refs: readonly ResourceRef[], authorization: BitemporalOptions["authorization"],
  mode?: "candidate", entityType?: string, caller = reader,
) {
  const labels = (context: ExecutionContext) => context.delegation?.rules?.blockedSensitivityLabels ?? [];
  const blocked = caller === reader ? labels(reader) : [...labels(reader), ...labels(caller)];
  let eligible = refs;
  if (blocked.length) {
    const denied = new Set(blocked.map(label => "label:" + label.trim().toLowerCase()));
    const kept: ResourceRef[] = [];
    for (const ref of refs) {
      const acl = await authorization?.indexTokensFor?.(ref);
      if (acl && !acl.labels.some(label => denied.has(label))) kept.push(ref);
    }
    eligible = kept;
  }
  const revisions = eligible.length ? await source.readableRevisions(reader, eligible, mode, entityType) : [];
  if (revisions.length !== eligible.length) throw new Error("A knowledge source returned an incomplete access check.");
  if (eligible.length === refs.length) return revisions;
  const checked = new Map(eligible.map((ref, i) => [ref, revisions[i]]));
  return refs.map(ref => checked.get(ref));
}

export function createBitemporalKnowledge({
  authorization,
  eraseIndexedPassages,
  store,
  sources,
  off,
  events,
  audit,
  notifications,
  memberships,
  adminPrivileges,
  now,
}: BitemporalOptions) {
  /**
   * Checks caller's CURRENT read access for each resource against its owning source module (U.4 / ADR 0081).
   * Explicitly excludes shielded/protected (`:protected`) files so body-derived facts never leak (Finding #5).
   */
  async function readableResourceKeys(context: ExecutionContext, resources: readonly ResourceRef[]): Promise<Set<string>> {
    const workspace = context.workspace;
    const turnedOff = await off(workspace);
    const groups = new Map<string, ResourceRef[]>();
    const seen = new Set<string>();
    for (const ref of resources) {
      if (ref.workspace !== workspace) continue;
      const key = resourceKeyOf(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      const source = sources.get(ref.type);
      if (!source || turnedOff.has(source.module)) continue;
      groups.set(ref.type, [...(groups.get(ref.type) ?? []), ref]);
    }
    const readable = new Set<string>();
    for (const [type, refs] of groups) {
      const source = sources.get(type)!;
      const revisions = await readableSourceRevisions(source, context, refs, authorization);
      refs.forEach((ref, i) => {
        const rev = revisions[i];
        if (rev !== undefined && !rev.endsWith(":protected")) readable.add(resourceKeyOf(ref));
      });
    }
    return readable;
  }

  /** Checks caller's CURRENT edit access to each resource via its owning source module (Finding #1). */
  async function editableResourceKeys(context: ExecutionContext, resources: readonly ResourceRef[]): Promise<Set<string>> {
    const workspace = context.workspace;
    const turnedOff = await off(workspace);
    const groups = new Map<string, ResourceRef[]>();
    const seen = new Set<string>();
    for (const ref of resources) {
      if (ref.workspace !== workspace) continue;
      const key = resourceKeyOf(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      const source = sources.get(ref.type);
      if (!source || turnedOff.has(source.module) || !source.editableResources) continue;
      groups.set(ref.type, [...(groups.get(ref.type) ?? []), ref]);
    }
    const editable = new Set<string>();
    for (const [type, refs] of groups) {
      const source = sources.get(type)!;
      const allowedIds = await source.editableResources!(context, refs);
      for (const ref of refs) {
        if (allowedIds.has(ref.id)) editable.add(resourceKeyOf(ref));
      }
    }
    return editable;
  }

  /** Filters stored facts strictly to those whose backing source the caller may CURRENTLY read (U.4). */
  async function filterReadableFacts(context: ExecutionContext, stored: readonly StoredBitemporalFact[], historyKey?: string): Promise<BitemporalFact[]> {
    // A private source's revision log is never an answer, a search result or a suggested fact.
    stored = stored.filter(fact => !fact.factKey.startsWith("source-history:") || fact.factKey === historyKey);
    if (!stored.length) return [];
    const linked = stored.filter(fact => fact.relationId && fact.objectId && fact.evidence?.passage &&
      (fact.sourceModule === "todos" || fact.sourceModule === "calendar") && fact.objectType !== "Person" && fact.objectType !== "Meeting");
    const targets = new Map<string, ResourceRef>();
    if (linked.length) {
      const ids = [...new Set(linked.map(fact => fact.objectId!))];
      for (let start = 0; start < ids.length; start += 100) {
        for (const entity of await store.entities(context.workspace, ids.slice(start, start + 100))) {
          if (entity.resource) targets.set(entity.id, entity.resource);
        }
      }
    }
    const allowed = await readableResourceKeys(context, [...stored.map(fact => fact.sourceResource), ...targets.values()]);
    const checked = new Set(linked);
    return stored.filter(fact => {
      if (!allowed.has(resourceKeyOf(fact.sourceResource))) return false;
      if (!checked.has(fact)) return true;
      const target = targets.get(fact.objectId!);
      return target && allowed.has(resourceKeyOf(target));
    }).map(projectFact);
  }

  async function isKnowledgeAdmin(context: ExecutionContext): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest") return false;
    // Delegated apps without explicit administration permission must NEVER escalate to knowledge admin (Finding #2).
    if (context.delegation && !context.delegation.administer) return false;
    if (context.scopes.includes("admin") || administers(context.role)) return true;
    if (memberships) {
      const places = await memberships.of(context.actor.id);
      if (administers(places.find((p) => p.id === context.workspace)?.role)) return true;
    }
    if (adminPrivileges) {
      const scope = await adminPrivileges.scopeForPrivileges(
        { ...stripAdminPrivilege(context), role: "member" },
        ["knowledge.ontology.manage", "admin.indexing.manage"],
      );
      if (scope?.mode === "organization") return true;
    }
    return false;
  }

  /** Checks whether the caller is an active non-guest member designated as KG3 owner of `entityType`. */
  async function isEntityTypeOwner(context: ExecutionContext, entityType: string): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest") return false;
    if (context.delegation && !context.delegation.administer) return false;
    const published = await store.publishedMappings(context.workspace);
    const mappings = published?.mappings ?? [];
    const match = mappings.find((m) => m.kind === "type" && m.id === entityType && m.ownerId)
      ?? mappings.find((m) => m.kind === "type" && m.source === entityType && m.ownerId);
    if (!match?.ownerId || match.ownerId !== context.actor.id) return false;
    if (memberships) {
      const places = await memberships.of(context.actor.id);
      const membership = places.find((p) => p.id === context.workspace);
      if (!membership || membership.role === "guest") return false;
    }
    return true;
  }

  /** Resolves the KG3 entity-type owner if declared, otherwise the organization's knowledge administrators. */
  async function resolveConflictOwnerAndRecipients(workspace: string, entityType: string): Promise<{ assignedToOwnerId?: string; recipients: string[] }> {
    const published = await store.publishedMappings(workspace);
    const mappings = published?.mappings ?? [];
    const exactMatch = mappings.find((m) => m.kind === "type" && m.id === entityType && m.ownerId);
    const sourceMatch = exactMatch ?? mappings.find((m) => m.kind === "type" && m.source === entityType && m.ownerId);
    if (sourceMatch?.ownerId) {
      return { assignedToOwnerId: sourceMatch.ownerId, recipients: [sourceMatch.ownerId] };
    }
    const recipients = new Set<string>();
    if (adminPrivileges) {
      for (const priv of ["knowledge.ontology.manage", "admin.indexing.manage"]) {
        const result = await adminPrivileges.whoCan(workspace, priv).catch(() => undefined);
        for (const holder of result?.holders ?? []) recipients.add(holder.userId);
      }
    }
    if (recipients.size === 0 && memberships?.administrators) {
      for (const adminId of await memberships.administrators(workspace).catch(() => [])) recipients.add(adminId);
    }
    const list = [...recipients];
    return { ...(list[0] ? { assignedToOwnerId: list[0] } : {}), recipients: list };
  }

  /**
   * Computes caller-safe overlap bounds strictly from the facts this caller can currently read,
   * so unreadable competing facts never leak their valid-time boundaries (Finding #2).
   */
  function callerOverlapOf(facts: readonly BitemporalFact[], fallbackStart: number, fallbackEnd: number | null): { overlapStart: number; overlapEnd: number | null } {
    if (!facts.length) return { overlapStart: fallbackStart, overlapEnd: fallbackEnd };
    let start = facts[0].validFrom;
    let end: number | null = facts[0].validTo;
    for (let i = 1; i < facts.length; i++) {
      const ov = validIntervalsOverlap(start, end, facts[i].validFrom, facts[i].validTo);
      if (ov) {
        start = ov.overlapStart;
        end = ov.overlapEnd;
      }
    }
    return { overlapStart: start, overlapEnd: end };
  }

  /**
   * Hydrates a conflict strictly for `context` with zero disclosure of unreadable sources (Findings #1 & #2):
   * - Open conflict: visible ONLY when caller can currently read at least 2 competing facts.
   * - Resolved conflict: visible ONLY when caller can currently read the winning fact (or >= 1 readable fact if no winning id).
   */
  async function hydrateConflictForCaller(context: ExecutionContext, stored: StoredKnowledgeConflict, scope?: ReadonlySet<string>): Promise<KnowledgeConflict | undefined> {
    const idsToLoad = [...new Set([...stored.factIds, ...(stored.resolvedWinningFactId ? [stored.resolvedWinningFactId] : [])])];
    const rawFacts: StoredBitemporalFact[] = [];
    for (const factId of idsToLoad) {
      const found = await store.getFact?.(context.workspace, factId);
      if (found && (!scope || scope.has(resourceKeyOf(found.sourceResource)))) rawFacts.push(found);
    }
    const readableFacts = await filterReadableFacts(context, rawFacts);
    if (stored.status === "open") {
      if (readableFacts.length < 2) return undefined;
    } else {
      if (readableFacts.length === 0) return undefined;
      if (stored.resolvedWinningFactId && !readableFacts.some((f) => f.id === stored.resolvedWinningFactId)) {
        return undefined;
      }
    }
    const { overlapStart, overlapEnd } = callerOverlapOf(readableFacts, stored.overlapStart, stored.overlapEnd);
    return {
      id: stored.id,
      factKey: stored.factKey,
      entityId: stored.entityId,
      entityType: stored.entityType,
      predicate: stored.predicate,
      status: stored.status,
      factIds: readableFacts.map((f) => f.id),
      facts: readableFacts,
      overlapStart,
      overlapEnd,
      ...(stored.assignedToOwnerId ? { assignedToOwnerId: stored.assignedToOwnerId } : {}),
      ...(stored.resolvedWinningFactId ? { resolvedWinningFactId: stored.resolvedWinningFactId } : {}),
      ...(stored.resolvedBy ? { resolvedBy: stored.resolvedBy } : {}),
      ...(stored.resolvedAt !== undefined ? { resolvedAt: stored.resolvedAt } : {}),
      ...(stored.resolutionNote ? { resolutionNote: stored.resolutionNote } : {}),
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    };
  }

  /**
   * Strips `inConflict` / `conflictGroupId` from any fact whose conflict group does NOT have at least 2
   * competing facts readable by `context`, eliminating single-fact conflict existence oracles (Findings #1 & #2).
   */
  async function maskUnreadableConflicts(
    context: ExecutionContext,
    facts: BitemporalFact[],
    knownVisibleConflictIds?: ReadonlySet<string>,
  ): Promise<BitemporalFact[]> {
    const flaggedGroupIds = [...new Set(facts.filter((f) => f.inConflict && f.conflictGroupId).map((f) => f.conflictGroupId!))];
    if (!flaggedGroupIds.length) return facts;
    const visibleIds = new Set<string>(knownVisibleConflictIds ?? []);
    // A query may already have restricted the competing facts to a time window and the admitted source set.
    for (const cid of knownVisibleConflictIds ? [] : flaggedGroupIds) {
      const stored = await store.getConflict?.(context.workspace, cid);
      if (stored && stored.status === "open") {
        const hydrated = await hydrateConflictForCaller(context, stored);
        if (hydrated) visibleIds.add(cid);
      }
    }
    return facts.map((fact) => {
      if (!fact.inConflict || !fact.conflictGroupId || visibleIds.has(fact.conflictGroupId)) return fact;
      const { conflictGroupId: _hidden, ...rest } = fact;
      return { ...rest, inConflict: false };
    });
  }

  function resolveSubjectId(workspace: string, subject: FactRecordInput["subject"]): string {
    if (subject.id?.trim()) return subject.id.trim();
    if (subject.resource) return entityOf(workspace, subject.type, { resource: subject.resource }).id;
    if (subject.principal) return entityOf(workspace, subject.type, { principal: subject.principal }).id;
    if (subject.name?.trim()) {
      return createHash("sha256").update(JSON.stringify(["subject", workspace, subject.type, subject.name.trim()])).digest("hex");
    }
    throw new WorkspaceError("invalid_input", "Specify the subject by id, resource, principal, or name.");
  }

  async function recordFact(input: FactRecordInput, context: ExecutionContext, options?: { fromModule: true }): Promise<FactRecordResult> {
    if (!store.insertFact || !store.listFacts || !store.supersedeFacts || !store.bitemporalAtomically) {
      throw new WorkspaceError("not_configured", "Bitemporal knowledge storage is not available.");
    }
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot record or modify workspace knowledge facts.");
    }
    if (input.source.workspace !== context.workspace) {
      throw new WorkspaceError("invalid_input", "The fact's source resource must belong to this organization.");
    }
    const subjectId = resolveSubjectId(context.workspace, input.subject);
    const factKey = input.factKey?.trim() || `${input.subject.type}:${subjectId}:${input.predicate}`;
    const sourceHistory = factKey.startsWith("source-history:");
    // Only the product that just committed its native revision may append this reserved key.
    // The public knowledge.fact.record capability never receives the trusted module option.
    if (sourceHistory && (!options?.fromModule || !input.sourceModule || input.sourceModule !== sources.get(input.source.type)?.module ||
      factKey !== `source-history:${input.source.type}:${input.source.id}` || (input.mode ?? "assert") !== "assert" ||
      !input.value || !Number.isSafeInteger(Number(input.value)) || Number(input.value) < 1 ||
      (await off(context.workspace)).has("knowledge"))) {
      throw new WorkspaceError("forbidden", "Source history is maintained by its owning module.");
    }
    // Caller MUST currently have unprotected read access to the backing source resource (Decision 0031 / U.4 / Finding #5).
    const readable = await readableResourceKeys(context, [input.source]);
    const newSourceKey = resourceKeyOf(input.source);
    if (!readable.has(newSourceKey)) {
      throw new WorkspaceError("forbidden", "You do not have current read access to the backing source resource.");
    }

    // Caller MUST hold edit permission on the backing source, KG3 entity type ownership, or knowledge admin standing (Finding #1).
    const admin = !sourceHistory && await isKnowledgeAdmin(context);
    const typeOwner = !sourceHistory && await isEntityTypeOwner(context, input.subject.type);
    const canEditSource = sourceHistory || (await editableResourceKeys(context, [input.source])).has(newSourceKey);
    if (!admin && !typeOwner && !canEditSource) {
      throw new WorkspaceError("forbidden", "Recording knowledge facts requires edit permission on the backing source, entity type ownership, or knowledge administrator access.");
    }

    const explicitPrincipal = input.principalId?.trim();
    const subjectPrincipal = input.subject.principal?.trim();
    const objectPrincipal = input.object?.principal?.trim();
    const referencedPrincipals = [explicitPrincipal, subjectPrincipal, objectPrincipal].filter(
      (principal): principal is string => Boolean(principal),
    );
    if (!admin && !typeOwner && referencedPrincipals.some((principal) => principal !== context.actor.id)) {
      throw new WorkspaceError("forbidden", "Only a knowledge administrator or entity type owner may attribute a fact to another principal.");
    }

    const sourceProvider = sources.get(input.source.type);
    const sourceModule = input.sourceModule?.trim() || sourceProvider?.module || input.source.type.split(".")[0] || "knowledge";
    const objectId = input.object ? resolveSubjectId(context.workspace, input.object) : undefined;
    const mode = input.mode ?? "assert";

    // Record time is ALWAYS the workspace clock (U.2).
    const recordedAt = now();
    const sourceTime = input.sourceTime !== undefined ? parseTemporalPoint(input.sourceTime, "start") : undefined;
    const temporalText = input.text ?? input.quote ?? input.value ?? "";
    const parsedFromText = temporalText ? extractTemporalValidity(temporalText, sourceTime ?? recordedAt) : undefined;
    const validFrom = input.validFrom !== undefined
      ? parseTemporalPoint(input.validFrom, "start")
      : (parsedFromText?.explicitValidFrom ? parsedFromText.validFrom : (sourceTime ?? recordedAt));
    const validTo = input.validTo === undefined
      ? (parsedFromText?.explicitValidTo ? parsedFromText.validTo : null)
      : (input.validTo === null ? null : parseTemporalPoint(input.validTo, "start"));

    if (validTo !== null && mode !== "retract" && validTo <= validFrom) {
      throw new WorkspaceError("invalid_input", "validTo must be strictly after validFrom.");
    }

    const principalId = explicitPrincipal || subjectPrincipal || objectPrincipal;
    const createdBy = context.actor.kind === "person" ? context.actor.id : undefined;
    const origin: "module" | "model" = input.extracted ? "model" : "module";
    // Search the name supplied with this version, never a current label from a
    // different source. Principal and resource names stay with their own directories.
    const subjectName = !principalId && !input.subject.resource && input.subject.type !== "Person"
      ? input.subject.name?.trim() : undefined;
    const evidence: StoredBitemporalFact["evidence"] = {
      ...(subjectName && { subjectName }),
      ...(input.quote && { quote: input.quote }),
      ...(input.confidence !== undefined && { confidence: input.confidence }),
    };
    const newFactId = randomUUID();
    const ownerInfo = sourceHistory ? { recipients: [] } : await resolveConflictOwnerAndRecipients(context.workspace, input.subject.type);

    // Pre-check current read & edit access for existing facts on this factKey so retract/correct/supersede_valid
    // can NEVER modify or return unreadable confidential facts (Finding #1).
    const preActive = sourceHistory ? [] : await store.listFacts(context.workspace, { factKey, activeOnly: true, limit: 200 });
    const preSources = preActive.map((f) => f.sourceResource);
    const readablePriorKeys = preSources.length ? await readableResourceKeys(context, preSources) : new Set<string>();
    const editablePriorKeys = preSources.length ? await editableResourceKeys(context, preSources) : new Set<string>();
    const modifiablePriorIds = new Set<string>();
    for (const prior of preActive) {
      const priorKey = resourceKeyOf(prior.sourceResource);
      if (priorKey === newSourceKey) {
        modifiablePriorIds.add(prior.id);
      } else if (readablePriorKeys.has(priorKey) && (admin || typeOwner || editablePriorKeys.has(priorKey))) {
        modifiablePriorIds.add(prior.id);
      }
    }

    const txResult = await store.bitemporalAtomically(async (tx) => {
      const activeForKey = await tx.listFacts!(context.workspace, { factKey, activeOnly: true, limit: 200 });
      // An older post-commit callback must never move a source's history backwards.
      if (sourceHistory && activeForKey.some(fact => Number(fact.valueText) >= Number(input.value))) {
        throw new WorkspaceError("conflict", "A newer source revision has already been recorded.");
      }
      const modifiable = activeForKey.filter((f) => resourceKeyOf(f.sourceResource) === newSourceKey || modifiablePriorIds.has(f.id));

      if (mode === "retract") {
        const closeAt = validTo ?? sourceTime ?? recordedAt;
        const sameSource = modifiable.filter((f) => resourceKeyOf(f.sourceResource) === newSourceKey);
        const targets = sameSource.length ? sameSource : (admin || typeOwner ? modifiable : []);
        if (!targets.length) throw new WorkspaceError("not_found", "No active fact found to retract for this factKey.");
        await tx.supersedeFacts!(context.workspace, targets.map((t) => t.id), recordedAt);
        let closedFact: StoredBitemporalFact | undefined;
        for (const prior of targets) {
          const closed: StoredBitemporalFact = {
            ...prior,
            id: randomUUID(),
            validTo: Math.max(prior.validFrom, closeAt),
            recordedAt,
            supersededAt: null,
            inConflict: false,
            conflictGroupId: undefined,
          };
          await tx.insertFact!(closed);
          closedFact ??= closed;
        }
        return { fact: closedFact!, conflict: undefined as StoredKnowledgeConflict | undefined, raised: false, attentionFacts: [] as StoredBitemporalFact[] };
      }

      if (mode === "correct") {
        let targets: StoredBitemporalFact[];
        if (input.supersedesFactId) {
          const explicit = modifiable.find((f) => f.id === input.supersedesFactId);
          if (!explicit) throw new WorkspaceError("not_found", "The fact version to correct was not found or is already superseded.");
          targets = [explicit];
        } else {
          const sameSource = modifiable.filter((f) => resourceKeyOf(f.sourceResource) === newSourceKey);
          targets = sameSource.length ? sameSource : (admin || typeOwner ? modifiable : []);
        }
        const effectiveValidFrom = input.validFrom !== undefined ? validFrom : (targets[0]?.validFrom ?? validFrom);
        if (targets.length) {
          await tx.supersedeFacts!(context.workspace, targets.map((t) => t.id), recordedAt);
        }
        const corrected: StoredBitemporalFact = {
          id: newFactId,
          workspace: context.workspace,
          factKey,
          subjectId,
          subjectType: input.subject.type,
          predicate: input.predicate,
          ...(objectId ? { objectId, objectType: input.object!.type } : {}),
          ...(input.value !== undefined ? { valueText: input.value } : {}),
          ...(input.valueJson !== undefined ? { valueJson: input.valueJson } : {}),
          sourceResource: input.source,
          sourceModule,
          origin,
          ...(Object.keys(evidence).length && { evidence }),
          sourceTime: sourceTime ?? effectiveValidFrom,
          validFrom: effectiveValidFrom,
          validTo,
          recordedAt,
          supersededAt: null,
          extracted: Boolean(input.extracted),
          ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
          inConflict: false,
          ...(principalId ? { principalId } : {}),
          ...(createdBy ? { createdBy } : {}),
        };
        await tx.insertFact!(corrected);
        return { fact: corrected, conflict: undefined as StoredKnowledgeConflict | undefined, raised: false, attentionFacts: [] as StoredBitemporalFact[] };
      }

      if (mode === "supersede_valid") {
        // Close ONLY modifiable prior active facts' valid time at `validFrom` without touching unreadable facts (Finding #1).
        for (const prior of modifiable) {
          if (prior.validFrom < validFrom && (prior.validTo === null || prior.validTo > validFrom)) {
            await tx.supersedeFacts!(context.workspace, [prior.id], recordedAt);
            const closedSlice: StoredBitemporalFact = {
              ...prior,
              id: randomUUID(),
              validTo: validFrom,
              recordedAt,
              supersededAt: null,
            };
            await tx.insertFact!(closedSlice);
          }
        }
        const nextFact: StoredBitemporalFact = {
          id: newFactId,
          workspace: context.workspace,
          factKey,
          subjectId,
          subjectType: input.subject.type,
          predicate: input.predicate,
          ...(objectId ? { objectId, objectType: input.object!.type } : {}),
          ...(input.value !== undefined ? { valueText: input.value } : {}),
          ...(input.valueJson !== undefined ? { valueJson: input.valueJson } : {}),
          sourceResource: input.source,
          sourceModule,
          origin,
          ...(Object.keys(evidence).length && { evidence }),
          sourceTime: sourceTime ?? validFrom,
          validFrom,
          validTo,
          recordedAt,
          supersededAt: null,
          extracted: Boolean(input.extracted),
          ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
          inConflict: false,
          ...(principalId ? { principalId } : {}),
          ...(createdBy ? { createdBy } : {}),
        };
        await tx.insertFact!(nextFact);
        return { fact: nextFact, conflict: undefined as StoredKnowledgeConflict | undefined, raised: false, attentionFacts: [] as StoredBitemporalFact[] };
      }

      // Default mode = "assert": same-source updates supersede their own earlier version;
      // different sources asserting different values over overlapping valid time raise a conflict without dropping either!
      const candidate: StoredBitemporalFact = {
        id: newFactId,
        workspace: context.workspace,
        factKey,
        subjectId,
        subjectType: input.subject.type,
        predicate: input.predicate,
        ...(objectId ? { objectId, objectType: input.object!.type } : {}),
        ...(input.value !== undefined ? { valueText: input.value } : {}),
        ...(input.valueJson !== undefined ? { valueJson: input.valueJson } : {}),
        sourceResource: input.source,
        sourceModule,
        origin,
        ...(Object.keys(evidence).length && { evidence }),
        sourceTime: sourceTime ?? validFrom,
        validFrom,
        validTo,
        recordedAt,
        supersededAt: null,
        extracted: Boolean(input.extracted),
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        inConflict: false,
        ...(principalId ? { principalId } : {}),
        ...(createdBy ? { createdBy } : {}),
      };
      const newNorm = normalizeFactValue(candidate);

      const sameSourceOverlapping = activeForKey.filter((other) => {
        if (resourceKeyOf(other.sourceResource) !== newSourceKey) return false;
        return Boolean(validIntervalsOverlap(other.validFrom, other.validTo, validFrom, validTo)) && normalizeFactValue(other) !== newNorm;
      });
      const supersededIds = new Set(sameSourceOverlapping.map((o) => o.id));
      if (sameSourceOverlapping.length) {
        await tx.supersedeFacts!(context.workspace, [...supersededIds], recordedAt);
        await tx.updateFactConflict!(context.workspace, [...supersededIds], null, false);
      }

      const remainingActive = activeForKey.filter((other) => !supersededIds.has(other.id));
      const conflictingOthers = remainingActive.filter((other) => {
        if (resourceKeyOf(other.sourceResource) === newSourceKey) return false;
        if (normalizeFactValue(other) === newNorm) return false;
        return Boolean(validIntervalsOverlap(other.validFrom, other.validTo, validFrom, validTo));
      });

      if (!conflictingOthers.length) {
        await tx.insertFact!(candidate);
        // If a same-source update resolved all overlapping disagreement on an open conflict, close it cleanly (Finding #11).
        if (sameSourceOverlapping.length) {
          const openConflict = await tx.findOpenConflict!(context.workspace, factKey);
          if (openConflict) {
            const activeAfter = [...remainingActive, candidate];
            let stillDisagrees = false;
            for (let i = 0; i < activeAfter.length && !stillDisagrees; i++) {
              for (let j = i + 1; j < activeAfter.length; j++) {
                if (
                  resourceKeyOf(activeAfter[i].sourceResource) !== resourceKeyOf(activeAfter[j].sourceResource) &&
                  normalizeFactValue(activeAfter[i]) !== normalizeFactValue(activeAfter[j]) &&
                  validIntervalsOverlap(activeAfter[i].validFrom, activeAfter[i].validTo, activeAfter[j].validFrom, activeAfter[j].validTo)
                ) {
                  stillDisagrees = true;
                  break;
                }
              }
            }
            if (!stillDisagrees) {
              await tx.updateFactConflict!(context.workspace, [...openConflict.factIds, candidate.id], openConflict.id, false);
              await tx.saveConflict!({
                ...openConflict,
                status: "resolved",
                resolvedWinningFactId: candidate.id,
                resolvedBy: context.actor.id,
                resolvedAt: recordedAt,
                resolutionNote: "Source updated to eliminate disagreement.",
                updatedAt: recordedAt,
              });
            }
          }
        }
        return { fact: candidate, conflict: undefined as StoredKnowledgeConflict | undefined, raised: false, attentionFacts: [] as StoredBitemporalFact[] };
      }

      // Overlapping conflict detected between distinct sources: keep BOTH and raise/update one review-queue conflict!
      let overlapStart = validFrom;
      let overlapEnd: number | null = validTo;
      for (const other of conflictingOthers) {
        const overlap = validIntervalsOverlap(overlapStart, overlapEnd, other.validFrom, other.validTo);
        if (overlap) {
          overlapStart = overlap.overlapStart;
          overlapEnd = overlap.overlapEnd;
        }
      }
      const existingConflict = await tx.findOpenConflict!(context.workspace, factKey);
      const conflictId = existingConflict?.id ?? randomUUID();
      const allFactIds = [...new Set([...(existingConflict?.factIds ?? []).filter((id) => !supersededIds.has(id)), ...conflictingOthers.map((o) => o.id), candidate.id])];
      const inserted: StoredBitemporalFact = { ...candidate, conflictGroupId: conflictId, inConflict: true };
      await tx.insertFact!(inserted);
      await tx.updateFactConflict!(context.workspace, allFactIds, conflictId, true);

      const conflict: StoredKnowledgeConflict = {
        id: conflictId,
        workspace: context.workspace,
        factKey,
        entityId: subjectId,
        entityType: input.subject.type,
        predicate: input.predicate,
        status: "open",
        factIds: allFactIds,
        overlapStart,
        overlapEnd,
        ...(ownerInfo.assignedToOwnerId ? { assignedToOwnerId: ownerInfo.assignedToOwnerId } : {}),
        createdAt: existingConflict?.createdAt ?? recordedAt,
        updatedAt: recordedAt,
      };
      await tx.saveConflict!(conflict);
      return { fact: inserted, conflict, raised: true, attentionFacts: [...conflictingOthers, inserted] };
    });

    const readableReturned = await filterReadableFacts(context, [txResult.fact], factKey);
    let projectedFact = readableReturned[0];
    if (!projectedFact) {
      throw new WorkspaceError("forbidden", "You do not have current read access to the recorded fact.");
    }

    let projectedConflict: KnowledgeConflict | undefined;
    if (txResult.conflict) {
      if (txResult.raised) {
        await events.publish(context, "knowledge.conflict.raised", {
          conflictId: txResult.conflict.id,
          factKey: txResult.conflict.factKey,
          entityId: txResult.conflict.entityId,
          entityType: txResult.conflict.entityType,
          predicate: txResult.conflict.predicate,
          factIds: txResult.conflict.factIds,
          ...(txResult.conflict.assignedToOwnerId ? { assignedToOwnerId: txResult.conflict.assignedToOwnerId } : {}),
        }, { subject: txResult.conflict.id }).catch(() => undefined);

        if (notifications && ownerInfo.recipients.length > 0 && txResult.attentionFacts.length >= 2) {
          // Filter recipients to ONLY active non-guest members who currently hold unprotected read access
          // to ALL competing sources so confidential conflicts never leak via attention notifications (Round 2).
          const competingSources = txResult.attentionFacts.map((fact) => fact.sourceResource);
          const requiredSourceKeys = [...new Set(competingSources.map(resourceKeyOf))];
          const authorizedRecipients: string[] = [];
          for (const recipientId of ownerInfo.recipients) {
            let role: WorkspaceRole = "member";
            if (memberships) {
              const places = await memberships.of(recipientId).catch(() => []);
              const found = places.find((p) => p.id === context.workspace);
              if (!found || found.role === "guest") continue;
              role = found.role;
            }
            const recipientContext: ExecutionContext = {
              workspace: context.workspace,
              role,
              actor: { id: recipientId, name: recipientId, kind: "person" },
              scopes: ["read"],
              channel: "http",
              requestId: context.requestId,
            };
            const readableForRecipient = await readableResourceKeys(recipientContext, competingSources);
            if (requiredSourceKeys.every((key) => readableForRecipient.has(key))) {
              authorizedRecipients.push(recipientId);
            }
          }
          if (authorizedRecipients.length > 0) {
            // Strictly content-free labels carrying valid `{ id, winningFactId }` inputs — NEVER embed fact values (Round 2).
            const actions = txResult.attentionFacts.slice(0, 3).map((fact, idx) => ({
              id: `accept_${fact.id.slice(0, 12)}`,
              label: `Accept option ${idx + 1}`,
              capability: knowledgeBitemporalCapabilities.resolveConflict.id,
              input: { id: txResult.conflict!.id, winningFactId: fact.id },
              fingerprint: `knowledge.conflict.resolve:${txResult.conflict!.id}:${fact.id}:${txResult.conflict!.updatedAt}`,
              primary: idx === 0,
              style: (idx === 0 ? "primary" : "outlined") as "primary" | "outlined",
            }));
            await notifications.notify(context, {
              recipients: authorizedRecipients,
              includeActor: authorizedRecipients.includes(context.actor.id),
              app: "knowledge",
              category: "review",
              key: `knowledge.conflict:${txResult.conflict.id}`,
              title: { id: "knowledge.notify.conflict.title", params: { predicate: txResult.conflict.predicate, entityType: txResult.conflict.entityType } },
              body: { id: "knowledge.notify.conflict.body", params: { factKey: txResult.conflict.factKey, count: txResult.conflict.factIds.length } },
              link: "/#/admin/knowledge",
              resource: { type: "knowledge.conflict", id: txResult.conflict.id },
              urgency: "normal",
              attention: {
                kind: "knowledge.conflict",
                level: "P2",
                decision: true,
                account: `Conflicting knowledge values for ${txResult.conflict.entityType} (${txResult.conflict.predicate})`,
                actions,
                secondLevelLinks: [{ kind: "other", label: "Open Knowledge Conflicts", href: "/#/admin/knowledge" }],
              },
            }).catch(() => undefined);
          }
        }
      }

      // Only expose the conflict (and `inConflict: true`) to callers who can currently read >= 2 competing facts (Findings #1 & #2).
      projectedConflict = await hydrateConflictForCaller(context, txResult.conflict);
      if (!projectedConflict && projectedFact.inConflict) {
        const { conflictGroupId: _hidden, ...rest } = projectedFact;
        projectedFact = { ...rest, inConflict: false };
      }
    }
    return { fact: projectedFact, ...(projectedConflict ? { conflict: projectedConflict } : {}) };
  }

  async function listFacts(input: FactsListInput, context: ExecutionContext): Promise<FactsListResult> {
    if (!store.listFacts) return { facts: [], conflicts: [] };
    const window = resolveBitemporalWindow(input, now());
    const requestedLimit = Math.max(1, Math.min(200, input.limit ?? 100));
    // Over-fetch before ACL filtering so unreadable rows do not starve caller-readable results (Finding #11).
    const stored = await store.listFacts(context.workspace, {
      ...(input.factKey ? { factKey: input.factKey } : {}),
      ...(input.subjectId ? { subjectId: input.subjectId } : {}),
      ...(input.subjectType ? { subjectType: input.subjectType } : {}),
      ...(input.predicate ? { predicate: input.predicate } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.inConflictOnly ? { inConflictOnly: true } : {}),
      validAt: window.validAt,
      knownAt: window.knownAt,
      limit: Math.min(500, Math.max(requestedLimit * 4, 100)),
    });
    const readable = (await filterReadableFacts(context, stored)).slice(0, requestedLimit);
    const conflictIds = [...new Set(readable.map((f) => f.conflictGroupId).filter((id): id is string => Boolean(id)))];
    const conflicts: KnowledgeConflict[] = [];
    const visibleConflictIds = new Set<string>();
    for (const conflictId of conflictIds) {
      const c = await store.getConflict?.(context.workspace, conflictId);
      if (c && c.status === "open") {
        const hydrated = await hydrateConflictForCaller(context, c);
        if (hydrated) {
          conflicts.push(hydrated);
          visibleConflictIds.add(hydrated.id);
        }
      }
    }
    const facts = await maskUnreadableConflicts(context, readable, visibleConflictIds);
    return { facts: input.inConflictOnly ? facts.filter((f) => f.inConflict) : facts, conflicts };
  }

  async function factHistory(input: FactHistoryInput, context: ExecutionContext): Promise<FactHistoryResult> {
    if (!store.listFacts) return { factKey: input.factKey ?? "", versions: [] };
    let factKey = input.factKey?.trim();
    if (!factKey && input.factId) {
      const target = await store.getFact?.(context.workspace, input.factId);
      if (!target) return { factKey: "", versions: [] };
      // Uniform hiding: never reveal `factKey` or existence of an unreadable factId (Finding #3).
      const allowed = await readableResourceKeys(context, [target.sourceResource]);
      if (!allowed.has(resourceKeyOf(target.sourceResource))) return { factKey: "", versions: [] };
      factKey = target.factKey;
    }
    if (!factKey && input.subjectId && input.predicate) {
      const rows = await store.listFacts(context.workspace, {
        subjectId: input.subjectId,
        predicate: input.predicate,
        includeHistory: true,
        limit: 500,
      });
      const readable = await maskUnreadableConflicts(context, await filterReadableFacts(context, rows));
      if (!readable.length) return { factKey: "", versions: [] };
      return { factKey: readable[0].factKey, versions: readable };
    }
    if (!factKey) {
      throw new WorkspaceError("invalid_input", "Specify factKey, factId, or subjectId with predicate.");
    }
    const allVersions = await store.listFacts(context.workspace, { factKey, includeHistory: true, limit: 500 });
    const versions = await maskUnreadableConflicts(context, await filterReadableFacts(context, allVersions, factKey));
    return { factKey, versions };
  }

  async function listConflicts(input: ConflictListInput, context: ExecutionContext): Promise<ConflictListResult> {
    if (!store.listConflicts) return { conflicts: [] };
    const admin = await isKnowledgeAdmin(context);
    const assignedFilter = input.assignedToMe || !admin ? context.actor.id : undefined;
    const requestedLimit = Math.max(1, Math.min(200, input.limit ?? 100));
    const raw = await store.listConflicts(context.workspace, {
      status: input.status ?? "open",
      ...(input.entityType ? { entityType: input.entityType } : {}),
      ...(assignedFilter ? { assignedToOwnerId: assignedFilter } : {}),
      limit: Math.min(500, Math.max(requestedLimit * 4, 100)),
    });
    const conflicts: KnowledgeConflict[] = [];
    for (const item of raw) {
      if (conflicts.length >= requestedLimit) break;
      // Strictly filter by caller's CURRENT access (KNO-003 / ADR 0081 / Finding #2 — never `|| admin`!).
      const hydrated = await hydrateConflictForCaller(context, item);
      if (hydrated) conflicts.push(hydrated);
    }
    return { conflicts };
  }

  async function resolveConflict(input: ConflictResolveInput, context: ExecutionContext): Promise<ConflictResolveResult> {
    if (!store.getConflict || !store.bitemporalAtomically) {
      throw new WorkspaceError("not_configured", "Bitemporal knowledge storage is not available.");
    }
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot resolve workspace knowledge conflicts.");
    }
    if (context.delegation && !context.delegation.administer) {
      throw new WorkspaceError("forbidden", "Delegated apps without administration access cannot resolve knowledge conflicts.");
    }
    const existing = await store.getConflict(context.workspace, input.id);
    if (!existing) throw new WorkspaceError("not_found", "This knowledge conflict does not exist.");
    const admin = await isKnowledgeAdmin(context);
    const typeOwner = await isEntityTypeOwner(context, existing.entityType);
    const isOwner = typeOwner || (existing.assignedToOwnerId !== undefined && existing.assignedToOwnerId === context.actor.id);
    if (!admin && !isOwner) {
      throw new WorkspaceError("forbidden", "Only the entity type owner or a knowledge administrator may resolve this conflict.");
    }

    // Verify caller currently has read access to the competing sources BEFORE checking status or winningFactId
    // so unauthorized callers never get a 400/409 state or existence oracle (Finding #2 / Round 2).
    const rawConflictFacts: StoredBitemporalFact[] = [];
    for (const fid of existing.factIds) {
      const f = await store.getFact?.(context.workspace, fid);
      if (f) rawConflictFacts.push(f);
    }
    const readableKeys = await readableResourceKeys(context, rawConflictFacts.map((f) => f.sourceResource));
    const readableFacts = rawConflictFacts.filter((f) => readableKeys.has(resourceKeyOf(f.sourceResource)));
    const readableActive = readableFacts.filter((f) => f.supersededAt === null);
    if (readableFacts.length < 2) {
      throw new WorkspaceError("forbidden", "Resolving a knowledge conflict requires current read access to the competing sources.");
    }
    if (existing.status === "resolved") {
      throw new WorkspaceError("conflict", "This knowledge conflict is already resolved.");
    }
    if (readableActive.length < 2) {
      throw new WorkspaceError("forbidden", "Resolving a knowledge conflict requires current read access to the competing sources.");
    }
    if (!input.winningFactId && !input.resolvedValue?.trim()) {
      throw new WorkspaceError("invalid_input", "Choose winningFactId or supply resolvedValue to resolve this conflict.");
    }
    if (input.winningFactId && !existing.factIds.includes(input.winningFactId)) {
      throw new WorkspaceError("invalid_input", "winningFactId must be one of the facts in this conflict.");
    }
    if (input.winningFactId) {
      const chosen = rawConflictFacts.find((f) => f.id === input.winningFactId);
      if (!chosen || !readableKeys.has(resourceKeyOf(chosen.sourceResource))) {
        throw new WorkspaceError("forbidden", "You do not have current read access to the selected winning fact's source.");
      }
      if (chosen.supersededAt !== null) {
        throw new WorkspaceError("conflict", "The selected winning fact version has already been superseded.");
      }
    }

    const resolvedAt = now();
    const result = await store.bitemporalAtomically(async (tx) => {
      let winningFact: StoredBitemporalFact | undefined;
      if (input.winningFactId) {
        const currentChosen = await tx.getFact!(context.workspace, input.winningFactId);
        if (!currentChosen || currentChosen.supersededAt !== null) {
          throw new WorkspaceError("conflict", "The selected winning fact version has already been superseded.");
        }
        const losers = existing.factIds.filter((id) => id !== input.winningFactId);
        if (losers.length) {
          await tx.supersedeFacts!(context.workspace, losers, resolvedAt);
          await tx.updateFactConflict!(context.workspace, losers, existing.id, false);
        }
        await tx.updateFactConflict!(context.workspace, [input.winningFactId], existing.id, false);
        winningFact = await tx.getFact!(context.workspace, input.winningFactId);
      } else {
        await tx.supersedeFacts!(context.workspace, existing.factIds, resolvedAt);
        await tx.updateFactConflict!(context.workspace, existing.factIds, existing.id, false);
        const base = readableActive[0];
        const validFrom = input.validFrom !== undefined ? parseTemporalPoint(input.validFrom, "start") : existing.overlapStart;
        const validTo = input.validTo === undefined
          ? existing.overlapEnd
          : (input.validTo === null ? null : parseTemporalPoint(input.validTo, "start"));
        if (validTo !== null && validTo <= validFrom) {
          throw new WorkspaceError("invalid_input", "validTo must be strictly after validFrom.");
        }
        // Create clean reconciled fact without copying stale contradicting evidence or quotes (Finding #2).
        winningFact = {
          id: randomUUID(),
          workspace: context.workspace,
          factKey: base.factKey,
          subjectId: base.subjectId,
          subjectType: base.subjectType,
          predicate: base.predicate,
          ...(base.objectId ? { objectId: base.objectId, objectType: base.objectType } : {}),
          valueText: input.resolvedValue!.trim(),
          sourceResource: base.sourceResource,
          sourceModule: base.sourceModule,
          origin: "module",
          sourceTime: resolvedAt,
          validFrom,
          validTo,
          recordedAt: resolvedAt,
          supersededAt: null,
          extracted: false,
          conflictGroupId: existing.id,
          inConflict: false,
          ...(base.principalId ? { principalId: base.principalId } : {}),
          createdBy: context.actor.id,
        };
        await tx.insertFact!(winningFact);
      }

      const resolved: StoredKnowledgeConflict = {
        ...existing,
        status: "resolved",
        resolvedWinningFactId: winningFact?.id,
        resolvedBy: context.actor.id,
        resolvedAt,
        ...(input.note?.trim() ? { resolutionNote: input.note.trim() } : {}),
        updatedAt: resolvedAt,
      };
      await tx.saveConflict!(resolved);
      return { conflict: resolved, winningFact };
    });

    await audit?.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: resolvedAt,
      actor: context.actor,
      channel: context.channel,
      capability: knowledgeBitemporalCapabilities.resolveConflict.id,
      outcome: "done",
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: {
        resource: { workspace: context.workspace, type: "knowledge.conflict", id: result.conflict.id },
      },
    }).catch(() => undefined);

    await events.publish(context, "knowledge.conflict.resolved", {
      conflictId: result.conflict.id,
      factKey: result.conflict.factKey,
      entityId: result.conflict.entityId,
      entityType: result.conflict.entityType,
      predicate: result.conflict.predicate,
      winningFactId: result.conflict.resolvedWinningFactId ?? "",
      resolvedBy: context.actor.id,
    }, { subject: result.conflict.id }).catch(() => undefined);

    const hydrated = await hydrateConflictForCaller(context, result.conflict);
    const winningProjected = result.winningFact ? (await filterReadableFacts(context, [result.winningFact]))[0] : undefined;
    return {
      conflict: hydrated ?? {
        id: result.conflict.id,
        factKey: result.conflict.factKey,
        entityId: result.conflict.entityId,
        entityType: result.conflict.entityType,
        predicate: result.conflict.predicate,
        status: "resolved",
        factIds: winningProjected ? [winningProjected.id] : [],
        facts: winningProjected ? [winningProjected] : [],
        overlapStart: winningProjected?.validFrom ?? result.conflict.overlapStart,
        overlapEnd: winningProjected?.validTo ?? result.conflict.overlapEnd,
        resolvedBy: result.conflict.resolvedBy,
        resolvedAt: result.conflict.resolvedAt,
        createdAt: result.conflict.createdAt,
        updatedAt: result.conflict.updatedAt,
      },
      ...(winningProjected ? { winningFact: winningProjected } : {}),
    };
  }

  /** Physically deletes EVERY bitemporal version of facts about/attributed to a person and writes a content-free audit record (U.6). */
  async function erasePerson(
    context: ExecutionContext,
    userId: string,
    options?: { reason?: string; trusted?: boolean },
  ): Promise<Awaited<ReturnType<KnowledgeErasurePort["erasePerson"]>>> {
    const targetUser = userId.trim();
    if (!targetUser) throw new WorkspaceError("invalid_input", "userId must be non-empty.");
    if (!options?.trusted && context.actor.kind !== "system") {
      if (context.role === "guest") {
        throw new WorkspaceError("forbidden", "Guests cannot erase workspace knowledge history.");
      }
      if (context.delegation && !context.delegation.administer) {
        throw new WorkspaceError("forbidden", "Delegated apps without administration access cannot erase knowledge history.");
      }
      if (targetUser !== context.actor.id && !await isKnowledgeAdmin(context)) {
        throw new WorkspaceError("forbidden", "Only the person themselves or a knowledge administrator may erase their knowledge history.");
      }
    }
    const personEntityId = entityOf(context.workspace, "Person", { principal: targetUser }).id;
    const extraKeys: string[] = [];
    if (memberships?.people) {
      const profiles = await memberships.people(context.workspace, [targetUser]).catch(() => []);
      for (const profile of profiles) {
        if (profile.email) extraKeys.push(profile.email.toLowerCase());
      }
    }
    const { erasedPassageIds, ...counts } = store.erasePersonFacts
      ? await store.erasePersonFacts(context.workspace, targetUser, personEntityId, extraKeys)
      : { factsDeleted: 0, relationsDeleted: 0, conflictsCleaned: 0, exclusionsDeleted: 0, erasedPassageIds: [] };
    await eraseIndexedPassages?.(context.workspace, erasedPassageIds ?? []);
    const erasedAt = now();

    // Audit confirms erasure occurred with ZERO erased content (U.6).
    await audit?.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: erasedAt,
      actor: context.actor,
      channel: context.channel,
      capability: knowledgeBitemporalCapabilities.erasePerson.id,
      outcome: "done",
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: {
        resource: { workspace: context.workspace, type: "knowledge.entity", id: personEntityId },
        knowledgeErasure: {
          userId: targetUser,
          factsDeleted: counts.factsDeleted,
          relationsDeleted: counts.relationsDeleted,
          conflictsCleaned: counts.conflictsCleaned,
          exclusionsDeleted: counts.exclusionsDeleted,
          ...(options?.reason ? { reason: options.reason } : {}),
        },
      },
    }).catch(() => undefined);

    await events.publish(context, "knowledge.person.erased", {
      userId: targetUser,
      factsDeleted: counts.factsDeleted,
      relationsDeleted: counts.relationsDeleted,
      conflictsCleaned: counts.conflictsCleaned,
      exclusionsDeleted: counts.exclusionsDeleted,
    }, { subject: targetUser }).catch(() => undefined);

    return {
      userId: targetUser,
      ...counts,
      erasedAt,
    };
  }

  /** Finds readable facts and open conflicts relevant to a search/answer query at `(validAt, knownAt)`. */
  async function factsForQuery(
    query: string,
    context: ExecutionContext,
    window: BitemporalWindow,
    relatedResources?: readonly ResourceRef[],
    onlyRelated = false,
  ): Promise<{ facts: BitemporalFact[]; conflicts: KnowledgeConflict[] }> {
    if (!store.listFacts) return { facts: [], conflicts: [] };
    const foundById = new Map<string, StoredBitemporalFact>();
    // Over-fetch before ACL filtering so hidden rows do not starve caller-readable matches (Finding #11).
    const scope = onlyRelated ? new Set(relatedResources?.map(resourceKeyOf)) : undefined;
    const byQuery = scope ? [] : await store.listFacts(context.workspace, {
      query,
      validAt: window.validAt,
      knownAt: window.knownAt,
      limit: 200,
    });
    for (const fact of byQuery) foundById.set(fact.id, fact);

    if (relatedResources?.length) {
      const sources = [...new Map(relatedResources.map(ref => [resourceKeyOf(ref), ref])).values()];
      const collect = (facts: StoredBitemporalFact[]) => {
        for (const fact of facts) if (!scope || scope.has(resourceKeyOf(fact.sourceResource))) foundById.set(fact.id, fact);
      };
      if (store.factsBySources && sources.length > 1) {
        collect(await store.factsBySources(context.workspace, sources, window.validAt, window.knownAt, 100));
      } else {
        for (const ref of sources) collect(await store.listFacts(context.workspace, {
          sourceResource: ref, validAt: window.validAt, knownAt: window.knownAt, limit: 100,
        }));
      }
    }

    // Pull conflict siblings active at BOTH `window.validAt` AND `window.knownAt`, and only expose conflicts
    // with >= 2 caller-readable competing facts (Findings #2 & #11).
    const conflictIds = new Set<string>();
    for (const fact of foundById.values()) {
      if (fact.inConflict && fact.conflictGroupId) conflictIds.add(fact.conflictGroupId);
    }
    const conflicts: KnowledgeConflict[] = [];
    const visibleConflictIds = new Set<string>();
    for (const conflictId of conflictIds) {
      const storedConflict = await store.getConflict?.(context.workspace, conflictId);
      if (!storedConflict || storedConflict.status !== "open") continue;
      for (const fid of storedConflict.factIds) {
        if (!foundById.has(fid)) {
          const sibling = await store.getFact?.(context.workspace, fid);
          if (
            sibling &&
            (!scope || scope.has(resourceKeyOf(sibling.sourceResource))) &&
            sibling.validFrom <= window.validAt &&
            (sibling.validTo === null || window.validAt < sibling.validTo) &&
            sibling.recordedAt <= window.knownAt &&
            (sibling.supersededAt === null || window.knownAt < sibling.supersededAt)
          ) {
            foundById.set(sibling.id, sibling);
          }
        }
      }
      const hydrated = await hydrateConflictForCaller(context, storedConflict, scope);
      if (hydrated) {
        // Keep only siblings valid & known within the query window.
        const windowFacts = hydrated.facts.filter(
          (f) =>
            f.validFrom <= window.validAt &&
            (f.validTo === null || window.validAt < f.validTo) &&
            f.recordedAt <= window.knownAt &&
            (f.supersededAt === null || window.knownAt < f.supersededAt),
        );
        if (windowFacts.length >= 2) {
          conflicts.push({ ...hydrated, facts: windowFacts, factIds: windowFacts.map((f) => f.id) });
          visibleConflictIds.add(hydrated.id);
        }
      }
    }

    const readable = await filterReadableFacts(context, [...foundById.values()]);
    const facts = await maskUnreadableConflicts(context, readable, visibleConflictIds);
    return { facts, conflicts };
  }

  /**
   * "Knowledge before models" review triggered when user feedback reports `out_of_date` or `missing_sources` (BP69 X.4).
   * Inspects Part U valid-time staleness and open conflicts for cited sources, resolves the KG3 entity type owner or
   * knowledge administrators, enforces U.4 / ADR 0081 current-access ACL checks per recipient so unreadable source details
   * never leak, and raises ONE deduplicated P2 `knowledge.source.review` attention item per source-set & week window.
   */
  async function flagSourceReview(
    workspace: string,
    input: {
      sourceKeys: string[];
      reason: "out_of_date" | "missing_sources";
      skillId?: string;
      taskId?: string;
      feedbackId: string;
    },
  ): Promise<{ checked: number; conflictsFound: number; notified: number }> {
    const cleanedKeys = [...new Set(input.sourceKeys.map((k) => k.trim()).filter(Boolean))];
    if (!cleanedKeys.length) return { checked: 0, conflictsFound: 0, notified: 0 };

    const timestamp = now();
    const keySet = new Set(cleanedKeys);
    const idTokens = new Set<string>();
    const parsedRefs: ResourceRef[] = [];
    let hasUnresolvedExplicitSource = false;
    for (const raw of cleanedKeys) {
      idTokens.add(raw);
      const colonIdx = raw.indexOf(":");
      if (colonIdx > 0 && colonIdx < raw.length - 1) {
        const type = raw.slice(0, colonIdx);
        const id = raw.slice(colonIdx + 1);
        idTokens.add(id);
        if (type === "knowledge.passage") {
          const passage = await store.passage(workspace, id).catch(() => undefined);
          if (passage?.resource) {
            parsedRefs.push(passage.resource);
            keySet.add(`${passage.resource.type}:${passage.resource.id}`);
            idTokens.add(passage.resource.id);
          } else {
            hasUnresolvedExplicitSource = true;
          }
        } else if (sources.has(type)) {
          parsedRefs.push({ workspace, type, id });
        }
      }
    }

    const allFacts = store.listFacts ? await store.listFacts(workspace, { limit: 500 }) : [];
    const matchedFacts = allFacts.filter((fact) => {
      if (fact.supersededAt !== null || fact.factKey.startsWith("source-history:")) return false;
      const typedKey = `${fact.sourceResource.type}:${fact.sourceResource.id}`;
      return (
        keySet.has(typedKey)
        || keySet.has(fact.sourceResource.id)
        || keySet.has(fact.factKey)
        || keySet.has(fact.subjectId)
        || idTokens.has(fact.sourceResource.id)
      );
    });

    const staleFacts = matchedFacts.filter((f) => f.validTo !== null && f.validTo <= timestamp);
    const openConflicts = store.listConflicts ? await store.listConflicts(workspace, { status: "open", limit: 200 }) : [];
    const matchedFactIdSet = new Set(matchedFacts.map((f) => f.id));
    const matchedConflicts = openConflicts.filter(
      (c) => c.factIds.some((fid) => matchedFactIdSet.has(fid)) || keySet.has(c.factKey) || keySet.has(c.entityId),
    );
    const conflictsFound = matchedConflicts.length + staleFacts.length;

    // Load ALL competing facts for EVERY matched conflict so U.4 ACL checks never create single-fact conflict oracles.
    const conflictFactsById = new Map<string, StoredBitemporalFact[]>();
    const resourceMap = new Map<string, ResourceRef>();
    for (const fact of matchedFacts) {
      resourceMap.set(resourceKeyOf(fact.sourceResource), fact.sourceResource);
    }
    for (const ref of parsedRefs) {
      resourceMap.set(resourceKeyOf(ref), ref);
    }
    for (const conflict of matchedConflicts) {
      const cFacts: StoredBitemporalFact[] = [];
      for (const fid of conflict.factIds) {
        const f = await store.getFact?.(workspace, fid);
        if (f) {
          cFacts.push(f);
          resourceMap.set(resourceKeyOf(f.sourceResource), f.sourceResource);
        }
      }
      conflictFactsById.set(conflict.id, cFacts);
    }
    const allCandidateSources = [...resourceMap.values()];
    const requiredDirectKeys = [...new Set(parsedRefs.map(resourceKeyOf))];

    // Resolve recipients: KG3 type owners of matched entity types first, plus knowledge admins fallback.
    const entityTypes = [...new Set([...matchedFacts.map((f) => f.subjectType), ...matchedConflicts.map((c) => c.entityType)])];
    const candidateRecipientIds = new Set<string>();
    if (entityTypes.length > 0) {
      for (const et of entityTypes) {
        const info = await resolveConflictOwnerAndRecipients(workspace, et);
        for (const r of info.recipients) candidateRecipientIds.add(r);
      }
    } else {
      const fallback = await resolveConflictOwnerAndRecipients(workspace, "__knowledge_source__");
      for (const r of fallback.recipients) candidateRecipientIds.add(r);
    }

    // Fail closed if an explicit `knowledge.passage:<id>` could not be resolved to its backing source resource.
    let notified = 0;
    if (notifications && !hasUnresolvedExplicitSource && candidateRecipientIds.size > 0) {
      const weekBucket = Math.floor(timestamp / (7 * DAY_MS));
      const dedupHash = createHash("sha256")
        .update(`${workspace}:${[...cleanedKeys].sort().join(",")}:${input.reason}:${weekBucket}`)
        .digest("hex")
        .slice(0, 24);
      const sysContext: ExecutionContext = {
        workspace,
        actor: { id: "system", name: "System", kind: "system" },
        scopes: ["write"],
        channel: "automation",
        requestId: `feedback-review:${input.feedbackId}`,
      };

      // Strictly enforce U.4 / ADR 0081 current-access ACL per recipient before notifying,
      // and omit any conflict ID or count where the recipient cannot read >= 2 competing facts!
      for (const recipientId of candidateRecipientIds) {
        let role: WorkspaceRole = "member";
        if (memberships) {
          const places = await memberships.of(recipientId).catch(() => []);
          const found = places.find((p) => p.id === workspace);
          if (!found || found.role === "guest") continue;
          role = found.role;
        }
        const recipientContext: ExecutionContext = {
          workspace,
          role,
          actor: { id: recipientId, name: recipientId, kind: "person" },
          scopes: ["read"],
          channel: "http",
          requestId: `feedback-review:${input.feedbackId}`,
        };
        const readableForRecipient = allCandidateSources.length > 0
          ? await readableResourceKeys(recipientContext, allCandidateSources)
          : new Set<string>();

        // Recipient must be able to read every explicitly flagged backing source (or at least one matched fact source when no explicit source ref was parsed).
        if (requiredDirectKeys.length > 0) {
          if (!requiredDirectKeys.every((key) => readableForRecipient.has(key))) continue;
        } else if (matchedFacts.length > 0) {
          if (!matchedFacts.some((f) => readableForRecipient.has(resourceKeyOf(f.sourceResource)))) continue;
        }

        const visibleStaleCount = staleFacts.filter((f) => readableForRecipient.has(resourceKeyOf(f.sourceResource))).length;
        const visibleConflicts = matchedConflicts.filter((conflict) => {
          const cFacts = conflictFactsById.get(conflict.id) ?? [];
          const readableCompeting = cFacts.filter((f) => readableForRecipient.has(resourceKeyOf(f.sourceResource)));
          return readableCompeting.length >= 2;
        });
        const visibleIssueCount = visibleConflicts.length + visibleStaleCount;
        const safeResourceId = visibleConflicts[0]?.id ?? dedupHash;

        const sent = await notifications.notify(sysContext, {
          recipients: [recipientId],
          includeActor: false,
          app: "knowledge",
          category: "review",
          key: `knowledge.source.review:${dedupHash}`,
          title: {
            id: "knowledge.notify.sourceReview.title",
            params: { reason: input.reason === "out_of_date" ? "out of date" : "missing sources" },
          },
          body: {
            id: "knowledge.notify.sourceReview.body",
            params: {
              count: cleanedKeys.length,
              conflicts: visibleIssueCount,
              reason: input.reason === "out_of_date" ? "out of date" : "missing sources",
            },
          },
          link: "/#/admin/knowledge",
          resource: { type: "knowledge.conflict", id: safeResourceId },
          actor: "system",
          urgency: "normal",
          attention: {
            kind: "knowledge.source.review",
            level: "P2",
            levelReason: `User feedback flagged ${cleanedKeys.length} knowledge source(s) as ${input.reason}; inspect knowledge validity before tuning models.`,
            decision: false,
            secondLevelLinks: [{ kind: "other", label: "Review Knowledge Sources & Conflicts", href: "/#/admin/knowledge" }],
          },
        }).catch(() => ({ told: [] as string[] }));
        notified += sent.told.length;
      }
    }

    return {
      checked: Math.max(cleanedKeys.length, matchedFacts.length),
      conflictsFound,
      notified,
    };
  }

  const capabilities: Capability[] = [
    {
      definition: knowledgeBitemporalCapabilities.recordFact,
      run: (input, context) => recordFact(input as unknown as FactRecordInput, context),
    },
    {
      definition: knowledgeBitemporalCapabilities.listFacts,
      run: (input, context) => listFacts(input as FactsListInput, context),
    },
    {
      definition: knowledgeBitemporalCapabilities.factHistory,
      run: (input, context) => factHistory(input as FactHistoryInput, context),
    },
    {
      definition: knowledgeBitemporalCapabilities.listConflicts,
      run: (input, context) => listConflicts(input as ConflictListInput, context),
    },
    {
      definition: knowledgeBitemporalCapabilities.resolveConflict,
      run: (input, context) => resolveConflict(input as unknown as ConflictResolveInput, context),
    },
    {
      definition: knowledgeBitemporalCapabilities.erasePerson,
      run: (input, context) => {
        const req = input as KnowledgePersonEraseInput;
        return erasePerson(context, req.userId ?? context.actor.id, { ...(req.reason ? { reason: req.reason } : {}) }) as Promise<KnowledgePersonEraseResult>;
      },
    },
  ];

  return {
    recordFact,
    listFacts,
    factHistory,
    listConflicts,
    resolveConflict,
    erasePerson,
    factsForQuery,
    flagSourceReview,
    readableResourceKeys,
    capabilities,
  };
}
