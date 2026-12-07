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
import { administers } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import { stripAdminPrivilege, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AuditRepository } from "@open-workspace/server-core/audit";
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

function utcDay(year: number, month: number, day: number): number | undefined {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return undefined;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const ms = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
  return ms;
}

/** Parses an ISO-8601 date/timestamp string or epoch ms into UTC epoch milliseconds. */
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
  const dateToken = "(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}\\s+(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\\s+\\d{4}|(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\\s+\\d{1,2},?\\s+\\d{4}|\\d{4}\\s*年\\s*\\d{1,2}\\s*月\\s*\\d{1,2}\\s*日)";

  const startPatterns = [
    new RegExp(`(?:effective|starting|beginning|from|as\\s+of)\\s+(?:on\\s+|from\\s+)?(${dateToken})`, "i"),
    new RegExp(`(?:自|从|生效日期[：:]?)\\s*(${dateToken})\\s*(?:起|生效|开始)?`),
    new RegExp(`(${dateToken})\\s*起\\s*(?:生效|执行|实施)`),
  ];

  let validFrom: number | undefined;
  for (const pattern of startPatterns) {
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
  const inclusiveEndPatterns = [
    new RegExp(`(?:until|through|ending|expires?\\s+on)\\s+(?:on\\s+)?(${dateToken})`, "i"),
    new RegExp(`(?:有效期至|截至|至)\\s*(${dateToken})`),
  ];
  for (const pattern of inclusiveEndPatterns) {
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
    const beforeMatch = new RegExp(`(?:before|prior\\s+to)\\s+(${dateToken})`, "i").exec(text);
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

export function createBitemporalKnowledge({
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
  /** Checks caller's CURRENT read access for each resource against its owning source module (U.4 / ADR 0081). */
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
      const revisions = await source.readableRevisions(context, refs);
      if (revisions.length !== refs.length) {
        throw new Error("A knowledge source returned an incomplete access check.");
      }
      refs.forEach((ref, i) => {
        if (revisions[i] !== undefined) readable.add(resourceKeyOf(ref));
      });
    }
    return readable;
  }

  /** Filters stored facts strictly to those whose backing source the caller may CURRENTLY read (U.4). */
  async function filterReadableFacts(context: ExecutionContext, stored: readonly StoredBitemporalFact[]): Promise<BitemporalFact[]> {
    if (!stored.length) return [];
    const allowed = await readableResourceKeys(context, stored.map((fact) => fact.sourceResource));
    return stored.filter((fact) => allowed.has(resourceKeyOf(fact.sourceResource))).map(projectFact);
  }

  async function isKnowledgeAdmin(context: ExecutionContext): Promise<boolean> {
    if (context.actor.kind === "system") return true;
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

  async function hydrateConflict(context: ExecutionContext, stored: StoredKnowledgeConflict): Promise<KnowledgeConflict> {
    const rawFacts: StoredBitemporalFact[] = [];
    for (const factId of stored.factIds) {
      const found = await store.getFact?.(context.workspace, factId);
      if (found) rawFacts.push(found);
    }
    const readableFacts = await filterReadableFacts(context, rawFacts);
    return {
      id: stored.id,
      factKey: stored.factKey,
      entityId: stored.entityId,
      entityType: stored.entityType,
      predicate: stored.predicate,
      status: stored.status,
      factIds: readableFacts.map((f) => f.id),
      facts: readableFacts,
      overlapStart: stored.overlapStart,
      overlapEnd: stored.overlapEnd,
      ...(stored.assignedToOwnerId ? { assignedToOwnerId: stored.assignedToOwnerId } : {}),
      ...(stored.resolvedWinningFactId ? { resolvedWinningFactId: stored.resolvedWinningFactId } : {}),
      ...(stored.resolvedBy ? { resolvedBy: stored.resolvedBy } : {}),
      ...(stored.resolvedAt !== undefined ? { resolvedAt: stored.resolvedAt } : {}),
      ...(stored.resolutionNote ? { resolutionNote: stored.resolutionNote } : {}),
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    };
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

  async function recordFact(input: FactRecordInput, context: ExecutionContext): Promise<FactRecordResult> {
    if (!store.insertFact || !store.listFacts || !store.supersedeFacts || !store.bitemporalAtomically) {
      throw new WorkspaceError("not_configured", "Bitemporal knowledge storage is not available.");
    }
    if (input.source.workspace !== context.workspace) {
      throw new WorkspaceError("invalid_input", "The fact's source resource must belong to this organization.");
    }
    // Caller MUST currently have read access to the backing source resource (Decision 0031 / U.4).
    const readable = await readableResourceKeys(context, [input.source]);
    if (!readable.has(resourceKeyOf(input.source))) {
      throw new WorkspaceError("forbidden", "You do not have current read access to the backing source resource.");
    }

    const sourceProvider = sources.get(input.source.type);
    const sourceModule = input.sourceModule?.trim() || sourceProvider?.module || input.source.type.split(".")[0] || "knowledge";
    const subjectId = resolveSubjectId(context.workspace, input.subject);
    const objectId = input.object ? resolveSubjectId(context.workspace, input.object) : undefined;
    const factKey = input.factKey?.trim() || `${input.subject.type}:${subjectId}:${input.predicate}`;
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

    const principalId = input.principalId ?? input.subject.principal ?? input.object?.principal;
    const createdBy = context.actor.kind === "person" ? context.actor.id : undefined;
    const origin: "module" | "model" = input.extracted ? "model" : "module";
    const newFactId = randomUUID();
    const ownerInfo = await resolveConflictOwnerAndRecipients(context.workspace, input.subject.type);

    const txResult = await store.bitemporalAtomically(async (tx) => {
      const activeForKey = await tx.listFacts!(context.workspace, { factKey, activeOnly: true, limit: 200 });
      const newSourceKey = resourceKeyOf(input.source);

      if (mode === "retract") {
        const closeAt = validTo ?? sourceTime ?? recordedAt;
        const targets = activeForKey.filter((f) => resourceKeyOf(f.sourceResource) === newSourceKey || activeForKey.length === 1);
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
        return { fact: closedFact!, conflict: undefined as StoredKnowledgeConflict | undefined, raised: false };
      }

      if (mode === "correct") {
        let targets: StoredBitemporalFact[];
        if (input.supersedesFactId) {
          const explicit = activeForKey.find((f) => f.id === input.supersedesFactId);
          if (!explicit) throw new WorkspaceError("not_found", "The fact version to correct was not found or is already superseded.");
          targets = [explicit];
        } else {
          const sameSource = activeForKey.filter((f) => resourceKeyOf(f.sourceResource) === newSourceKey);
          targets = sameSource.length ? sameSource : activeForKey;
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
          ...(input.quote || input.confidence !== undefined ? { evidence: { ...(input.quote ? { quote: input.quote } : {}), ...(input.confidence !== undefined ? { confidence: input.confidence } : {}) } } : {}),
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
        return { fact: corrected, conflict: undefined as StoredKnowledgeConflict | undefined, raised: false };
      }

      if (mode === "supersede_valid") {
        // Close prior active facts' valid time at `validFrom` by superseding old belief and inserting closed valid-time slice.
        for (const prior of activeForKey) {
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
          ...(input.quote || input.confidence !== undefined ? { evidence: { ...(input.quote ? { quote: input.quote } : {}), ...(input.confidence !== undefined ? { confidence: input.confidence } : {}) } } : {}),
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
        return { fact: nextFact, conflict: undefined as StoredKnowledgeConflict | undefined, raised: false };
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
        ...(input.quote || input.confidence !== undefined ? { evidence: { ...(input.quote ? { quote: input.quote } : {}), ...(input.confidence !== undefined ? { confidence: input.confidence } : {}) } } : {}),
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
      if (sameSourceOverlapping.length) {
        await tx.supersedeFacts!(context.workspace, sameSourceOverlapping.map((o) => o.id), recordedAt);
      }

      const conflictingOthers = activeForKey.filter((other) => {
        if (resourceKeyOf(other.sourceResource) === newSourceKey) return false;
        if (normalizeFactValue(other) === newNorm) return false;
        return Boolean(validIntervalsOverlap(other.validFrom, other.validTo, validFrom, validTo));
      });

      if (!conflictingOthers.length) {
        await tx.insertFact!(candidate);
        return { fact: candidate, conflict: undefined as StoredKnowledgeConflict | undefined, raised: false };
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
      const allFactIds = [...new Set([...(existingConflict?.factIds ?? []), ...conflictingOthers.map((o) => o.id), candidate.id])];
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
      return { fact: inserted, conflict, raised: true };
    });

    const projectedFact = projectFact(txResult.fact);
    let projectedConflict: KnowledgeConflict | undefined;
    if (txResult.conflict) {
      projectedConflict = await hydrateConflict(context, txResult.conflict);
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

        if (notifications && ownerInfo.recipients.length > 0) {
          await notifications.notify(context, {
            recipients: ownerInfo.recipients,
            includeActor: true,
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
              actions: [
                {
                  id: "resolve",
                  label: "Review and resolve conflict",
                  capability: knowledgeBitemporalCapabilities.resolveConflict.id,
                  input: { id: txResult.conflict.id },
                  fingerprint: `knowledge.conflict.resolve:${txResult.conflict.id}:${txResult.conflict.updatedAt}`,
                  primary: true,
                  style: "primary",
                },
              ],
              secondLevelLinks: [{ kind: "other", label: "Open Knowledge Conflicts", href: "/#/admin/knowledge" }],
            },
          }).catch(() => undefined);
        }
      }
    }
    return { fact: projectedFact, ...(projectedConflict ? { conflict: projectedConflict } : {}) };
  }

  async function listFacts(input: FactsListInput, context: ExecutionContext): Promise<FactsListResult> {
    if (!store.listFacts) return { facts: [], conflicts: [] };
    const window = resolveBitemporalWindow(input, now());
    const stored = await store.listFacts(context.workspace, {
      ...(input.factKey ? { factKey: input.factKey } : {}),
      ...(input.subjectId ? { subjectId: input.subjectId } : {}),
      ...(input.subjectType ? { subjectType: input.subjectType } : {}),
      ...(input.predicate ? { predicate: input.predicate } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.inConflictOnly ? { inConflictOnly: true } : {}),
      validAt: window.validAt,
      knownAt: window.knownAt,
      limit: input.limit ?? 100,
    });
    const facts = await filterReadableFacts(context, stored);
    const conflictIds = [...new Set(facts.map((f) => f.conflictGroupId).filter((id): id is string => Boolean(id)))];
    const conflicts: KnowledgeConflict[] = [];
    for (const conflictId of conflictIds) {
      const c = await store.getConflict?.(context.workspace, conflictId);
      if (c && c.status === "open") {
        const hydrated = await hydrateConflict(context, c);
        if (hydrated.facts.length > 0) conflicts.push(hydrated);
      }
    }
    return { facts, conflicts };
  }

  async function factHistory(input: FactHistoryInput, context: ExecutionContext): Promise<FactHistoryResult> {
    if (!store.listFacts) return { factKey: input.factKey ?? "", versions: [] };
    let factKey = input.factKey?.trim();
    if (!factKey && input.factId) {
      const target = await store.getFact?.(context.workspace, input.factId);
      if (!target) return { factKey: "", versions: [] };
      factKey = target.factKey;
    }
    if (!factKey && input.subjectId && input.predicate) {
      const rows = await store.listFacts(context.workspace, {
        subjectId: input.subjectId,
        predicate: input.predicate,
        includeHistory: true,
        limit: 500,
      });
      const readable = await filterReadableFacts(context, rows);
      return { factKey: readable[0]?.factKey ?? `${input.subjectId}:${input.predicate}`, versions: readable };
    }
    if (!factKey) {
      throw new WorkspaceError("invalid_input", "Specify factKey, factId, or subjectId with predicate.");
    }
    const allVersions = await store.listFacts(context.workspace, { factKey, includeHistory: true, limit: 500 });
    const versions = await filterReadableFacts(context, allVersions);
    return { factKey, versions };
  }

  async function listConflicts(input: ConflictListInput, context: ExecutionContext): Promise<ConflictListResult> {
    if (!store.listConflicts) return { conflicts: [] };
    const admin = await isKnowledgeAdmin(context);
    const assignedFilter = input.assignedToMe || !admin ? context.actor.id : undefined;
    const raw = await store.listConflicts(context.workspace, {
      status: input.status ?? "open",
      ...(input.entityType ? { entityType: input.entityType } : {}),
      ...(assignedFilter ? { assignedToOwnerId: assignedFilter } : {}),
      limit: input.limit ?? 100,
    });
    const conflicts: KnowledgeConflict[] = [];
    for (const item of raw) {
      const hydrated = await hydrateConflict(context, item);
      // Only expose conflicts where caller can read at least one backing source or is an admin managing the queue.
      if (hydrated.facts.length > 0 || admin) conflicts.push(hydrated);
    }
    return { conflicts };
  }

  async function resolveConflict(input: ConflictResolveInput, context: ExecutionContext): Promise<ConflictResolveResult> {
    if (!store.getConflict || !store.bitemporalAtomically) {
      throw new WorkspaceError("not_configured", "Bitemporal knowledge storage is not available.");
    }
    const existing = await store.getConflict(context.workspace, input.id);
    if (!existing) throw new WorkspaceError("not_found", "This knowledge conflict does not exist.");
    const admin = await isKnowledgeAdmin(context);
    const isOwner = existing.assignedToOwnerId !== undefined && existing.assignedToOwnerId === context.actor.id;
    if (!admin && !isOwner) {
      throw new WorkspaceError("forbidden", "Only the entity type owner or a knowledge administrator may resolve this conflict.");
    }
    if (existing.status === "resolved") {
      throw new WorkspaceError("conflict", "This knowledge conflict is already resolved.");
    }
    if (!input.winningFactId && !input.resolvedValue?.trim()) {
      throw new WorkspaceError("invalid_input", "Choose winningFactId or supply resolvedValue to resolve this conflict.");
    }
    if (input.winningFactId && !existing.factIds.includes(input.winningFactId)) {
      throw new WorkspaceError("invalid_input", "winningFactId must be one of the facts in this conflict.");
    }

    const resolvedAt = now();
    const result = await store.bitemporalAtomically(async (tx) => {
      let winningFact: StoredBitemporalFact | undefined;
      if (input.winningFactId) {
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
        const first = await tx.getFact!(context.workspace, existing.factIds[0]);
        if (!first) throw new WorkspaceError("not_found", "No underlying fact found for this conflict.");
        const validFrom = input.validFrom !== undefined ? parseTemporalPoint(input.validFrom, "start") : existing.overlapStart;
        const validTo = input.validTo === undefined
          ? existing.overlapEnd
          : (input.validTo === null ? null : parseTemporalPoint(input.validTo, "start"));
        winningFact = {
          ...first,
          id: randomUUID(),
          valueText: input.resolvedValue!.trim(),
          valueJson: undefined,
          validFrom,
          validTo,
          recordedAt: resolvedAt,
          supersededAt: null,
          conflictGroupId: existing.id,
          inConflict: false,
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

    const hydrated = await hydrateConflict(context, result.conflict);
    const winningProjected = result.winningFact ? (await filterReadableFacts(context, [result.winningFact]))[0] : undefined;
    return { conflict: hydrated, ...(winningProjected ? { winningFact: winningProjected } : {}) };
  }

  /** Physically deletes EVERY bitemporal version of facts about/attributed to a person and writes a content-free audit record (U.6). */
  async function erasePerson(
    context: ExecutionContext,
    userId: string,
    options?: { reason?: string; trusted?: boolean },
  ): Promise<Awaited<ReturnType<KnowledgeErasurePort["erasePerson"]>>> {
    const targetUser = userId.trim();
    if (!targetUser) throw new WorkspaceError("invalid_input", "userId must be non-empty.");
    if (!options?.trusted && context.actor.kind !== "system" && targetUser !== context.actor.id && !await isKnowledgeAdmin(context)) {
      throw new WorkspaceError("forbidden", "Only the person themselves or a knowledge administrator may erase their knowledge history.");
    }
    const personEntityId = entityOf(context.workspace, "Person", { principal: targetUser }).id;
    const extraKeys: string[] = [];
    if (memberships?.people) {
      const profiles = await memberships.people(context.workspace, [targetUser]).catch(() => []);
      for (const profile of profiles) {
        if (profile.email) extraKeys.push(profile.email.toLowerCase());
      }
    }
    const counts = store.erasePersonFacts
      ? await store.erasePersonFacts(context.workspace, targetUser, personEntityId, extraKeys)
      : { factsDeleted: 0, relationsDeleted: 0, conflictsCleaned: 0, exclusionsDeleted: 0 };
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
  };

  /** Finds readable facts and open conflicts relevant to a search/answer query at `(validAt, knownAt)`. */
  async function factsForQuery(
    query: string,
    context: ExecutionContext,
    window: BitemporalWindow,
    relatedResources?: readonly ResourceRef[],
  ): Promise<{ facts: BitemporalFact[]; conflicts: KnowledgeConflict[] }> {
    if (!store.listFacts) return { facts: [], conflicts: [] };
    const foundById = new Map<string, StoredBitemporalFact>();
    const byQuery = await store.listFacts(context.workspace, {
      query,
      validAt: window.validAt,
      knownAt: window.knownAt,
      limit: 50,
    });
    for (const fact of byQuery) foundById.set(fact.id, fact);

    if (relatedResources?.length) {
      const seenKeys = new Set<string>();
      for (const ref of relatedResources) {
        const key = resourceKeyOf(ref);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const bySource = await store.listFacts(context.workspace, {
          sourceResource: ref,
          validAt: window.validAt,
          knownAt: window.knownAt,
          limit: 50,
        });
        for (const fact of bySource) foundById.set(fact.id, fact);
      }
    }

    // If any matched fact belongs to an open conflict, pull ALL sibling facts in that conflict so BOTH sides are always cited!
    const conflictIds = new Set<string>();
    for (const fact of foundById.values()) {
      if (fact.inConflict && fact.conflictGroupId) conflictIds.add(fact.conflictGroupId);
    }
    const conflicts: KnowledgeConflict[] = [];
    for (const conflictId of conflictIds) {
      const storedConflict = await store.getConflict?.(context.workspace, conflictId);
      if (!storedConflict || storedConflict.status !== "open") continue;
      for (const fid of storedConflict.factIds) {
        if (!foundById.has(fid)) {
          const sibling = await store.getFact?.(context.workspace, fid);
          if (sibling && sibling.recordedAt <= window.knownAt && (sibling.supersededAt === null || window.knownAt < sibling.supersededAt)) {
            foundById.set(sibling.id, sibling);
          }
        }
      }
      const hydrated = await hydrateConflict(context, storedConflict);
      if (hydrated.facts.length > 0) conflicts.push(hydrated);
    }

    const facts = await filterReadableFacts(context, [...foundById.values()]);
    return { facts, conflicts };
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
    readableResourceKeys,
    capabilities,
  };
}
