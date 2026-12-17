import { randomBytes, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ProcessCatalogEntry, ProcessStepDefinition } from "@open-workspace/core/process-ops";
import type {
  Ocel2AttributeDefinition,
  Ocel2Event,
  Ocel2EventType,
  Ocel2Log,
  Ocel2Object,
  Ocel2ObjectType,
  ProcessContextExampleCase,
  ProcessContextRequest,
  ProcessContextResult,
  ProcessContextStepSummary,
  ProcessImportedCaseRecord,
  ProcessStandardsExportResult,
  ProcessStandardsFormat,
  ProcessStandardsImportRecord,
  ProcessStandardsImportResult,
} from "@open-workspace/core/process-standards";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { DecisionEvidencePort, ProjectRecordsPort } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { OntologyInfoPort } from "@open-workspace/server-core/learning";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { CrossSystemOutcomesRepository } from "@open-workspace/server-core/outcomes-stages";
import type { ProcessContextPort, ProcessStandardsRepository } from "@open-workspace/server-core/process-standards";
import type { CrossSystemTracesRepository } from "@open-workspace/server-core/trace-propagation";
import type { ProcessOpsRepository } from "./process-ops-repository.ts";
import {
  bpmn2ModelToProcessSteps,
  exportOpenWorkflowToBpmn2,
  exportProcessCatalogToBpmn2,
  parseBpmn2Xml,
} from "./process-standards-bpmn.ts";
import {
  deriveCasesAndStepsFromOcel2,
  exportOcel2SqliteBuffer,
  MAX_OCEL_SQLITE_BYTES,
  parseOcel2Json,
  parseOcel2SqliteBuffer,
  pseudonymizeActor,
  serializeOcel2Json,
  slugifyProcessName,
} from "./process-standards-ocel.ts";
import { exportOcel2ToXes, parseXesXml } from "./process-standards-xes.ts";

/*
 * BP80 — Process Standards Service (Y.8, Y.10, Z.17 E.13; XSY-BP-008, XSY-BP-010, XSY-BP-AT-06).
 *
 * Hard invariants:
 *   1. Works 100% with ZERO AI model configured (`P.3`).
 *   2. Enforces workspace isolation, admin privilege (`models.process.manage`), S.1 de-identification,
 *      and live caller read rights on decisions, evidence items, and flows (NEVER exports unreadable
 *      private decisions or leaks unauthorized past cases!).
 *   3. `PROCESS_CONTEXT_PORT` returns ONLY cases that ended strictly in `completed_in_business_terms`
 *      (`Y.9`), strictly excluding `unknown` and `failed` cases and any case referencing an unreadable
 *      private decision or restricted scope.
 */

export interface ProcessStandardsServiceOptions {
  repository: ProcessStandardsRepository;
  processOpsRepository: ProcessOpsRepository;
  crossSystemTraces?: CrossSystemTracesRepository;
  crossSystemOutcomes?: CrossSystemOutcomesRepository;
  decisions?: () => ProjectRecordsPort | undefined;
  decisionEvidence?: () => DecisionEvidencePort | undefined;
  ontology?: () => OntologyInfoPort | undefined;
  capabilities?: () => CapabilityRegistry | undefined;
  adminPrivileges?: AdminPrivilegeService;
  memberships?: Memberships;
  audit: AuditRepository;
  events?: Events;
  now?: () => number;
}

export interface ProcessStandardsExportInput {
  format: ProcessStandardsFormat;
  processId?: string;
  flowId?: string;
  sinceMs?: number;
  untilMs?: number;
  includePersonalData?: boolean;
}

export interface ProcessStandardsImportInput {
  format: ProcessStandardsFormat;
  payload: string;
  sourceName: string;
  processName?: string;
  processSlug?: string;
}

export interface ProcessStandardsListImportsInput {
  format?: ProcessStandardsFormat;
  processId?: string;
  limit?: number;
}

function tokenizeQuery(text: string | undefined): string[] {
  if (!text) return [];
  return [...new Set(
    text
      .toLowerCase()
      .split(/[\s,.;:/\\()[\]{}|_-]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2),
  )];
}

function scoreOverlap(tokens: readonly string[], haystack: string): number {
  if (!tokens.length) return 0.5;
  const lower = haystack.toLowerCase();
  let hits = 0;
  for (const tok of tokens) {
    if (lower.includes(tok)) hits += 1;
  }
  return Number((hits / tokens.length).toFixed(3));
}

function isLikelyPersonalIdentifier(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.includes("@")) return true;
  if (/^(?:u-|usr_|user[:_-]|person[:_-])/i.test(trimmed)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return true;
  return false;
}

function safeRoleLabel(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("actor_")) return undefined;
  if (isLikelyPersonalIdentifier(trimmed)) return undefined;
  return trimmed;
}

/** Collects EVERY decision ID referenced anywhere on an imported case (metadata, objects, or events). */
function extractAllCaseDecisionIds(c: ProcessImportedCaseRecord): string[] {
  const ids = new Set<string>();
  const meta = c.metadata ?? {};
  if (typeof meta.decisionId === "string" && meta.decisionId.trim()) {
    ids.add(meta.decisionId.trim());
  }
  if (Array.isArray(meta.decisionIds)) {
    for (const raw of meta.decisionIds) {
      if (typeof raw === "string" && raw.trim()) ids.add(raw.trim());
    }
  }
  for (const obj of c.objects ?? []) {
    if (obj.ontologyType === "Decision" || obj.type.toLowerCase() === "decision") {
      const attrId = obj.attributes?.decisionId ?? obj.attributes?.decision_id;
      if (typeof attrId === "string" && attrId.trim()) {
        ids.add(attrId.trim());
      } else {
        const stripped = obj.id.replace(/^decision:/i, "").trim();
        if (stripped) ids.add(stripped);
      }
    }
  }
  for (const ev of c.events ?? []) {
    const attrs = ev.attributes;
    if (!attrs) continue;
    for (const key of ["decision_id", "decisionId", "ow:decision_id"]) {
      const val = attrs[key];
      if (typeof val === "string" && val.trim()) ids.add(val.trim());
    }
  }
  return [...ids];
}

function decodeBase64Strict(raw: string): Buffer {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned) {
    throw new WorkspaceError("invalid_input", "OCEL 2.0 SQLite base64 payload is empty.");
  }
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > MAX_OCEL_SQLITE_BYTES) {
    throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite payload exceeds the ${MAX_OCEL_SQLITE_BYTES}-byte limit.`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new WorkspaceError("invalid_input", "OCEL 2.0 SQLite payload must be valid base64.");
  }
  return Buffer.from(cleaned, "base64");
}

function mergeProcessSteps(existing: readonly ProcessStepDefinition[], incoming: readonly ProcessStepDefinition[]): ProcessStepDefinition[] {
  const byId = new Map<string, ProcessStepDefinition>();
  for (const step of existing) {
    byId.set(step.id, { ...step, transitionsTo: [...step.transitionsTo] });
  }
  for (const step of incoming) {
    const prev = byId.get(step.id);
    if (!prev) {
      byId.set(step.id, { ...step, transitionsTo: [...step.transitionsTo] });
    } else {
      const mergedTransitions = [...new Set([...prev.transitionsTo, ...step.transitionsTo])];
      byId.set(step.id, {
        ...prev,
        name: step.name || prev.name,
        app: step.app || prev.app,
        ...(step.role ? { role: step.role } : prev.role ? { role: prev.role } : {}),
        ...(step.avgDurationMs !== undefined ? { avgDurationMs: step.avgDurationMs } : {}),
        transitionsTo: mergedTransitions,
      });
    }
  }
  return [...byId.values()];
}

export function createProcessStandardsService(options: ProcessStandardsServiceOptions) {
  const {
    repository,
    processOpsRepository,
    crossSystemTraces,
    crossSystemOutcomes,
    adminPrivileges,
    memberships,
    audit,
    events,
  } = options;
  const now = options.now ?? Date.now;

  async function requirePrivilege(context: ExecutionContext, privileges: readonly string[], message: string): Promise<void> {
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", message);
    }
    if (adminPrivileges) {
      const scope = await adminPrivileges.scopeForPrivileges(context, privileges).catch(() => undefined);
      if (scope?.mode === "organization") return;
      throw new WorkspaceError("forbidden", message);
    }
    if (!isUnrestrictedOrgAdmin(context)) {
      throw new WorkspaceError("forbidden", message);
    }
  }

  async function writeAudit(context: ExecutionContext, capability: string, ending: string, resourceId?: string): Promise<void> {
    await audit.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: now(),
      actor: context.actor,
      channel: context.channel,
      capability,
      outcome: "done",
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: {
        service: "models",
        ...(resourceId ? { resource: { workspace: context.workspace, type: "models.process", id: resourceId } } : {}),
        ending,
      },
    }).catch(() => undefined);
  }

  async function assembleWorkspaceOcel2(
    context: ExecutionContext,
    input: { processId?: string; sinceMs?: number; untilMs?: number; includePersonalData?: boolean },
  ): Promise<{
    log: Ocel2Log;
    caseCount: number;
    decisionCount: number;
    evidenceCount: number;
    externalReferenceCount: number;
    deidentified: boolean;
    warnings: string[];
    logName: string;
  }> {
    const workspace = context.workspace;
    const warnings: string[] = [];
    const allowPersonal = Boolean(input.includePersonalData) && isUnrestrictedOrgAdmin(context);
    const deidentified = !allowPersonal;
    // Per-export random 16-byte nonce: consistent within this export, non-linkable across exports.
    const salt = `bp80:${workspace}:${randomBytes(16).toString("hex")}`;
    const formatActor = (actorId: string | undefined): string | undefined => {
      if (!actorId?.trim()) return undefined;
      if (!deidentified) return actorId.trim();
      if (!isLikelyPersonalIdentifier(actorId) && actorId.length <= 40 && !actorId.includes(" ")) {
        return actorId.startsWith("actor_") ? actorId : pseudonymizeActor(actorId, salt);
      }
      return pseudonymizeActor(actorId, salt);
    };

    const inWindow = (tsMs: number): boolean => {
      if (!Number.isFinite(tsMs)) return false;
      if (input.sinceMs !== undefined && tsMs < input.sinceMs) return false;
      if (input.untilMs !== undefined && tsMs > input.untilMs) return false;
      return true;
    };

    // Optional process lookup (by id or slug). When specified, strictly scope every source to `targetProcess`.
    let targetProcess: ProcessCatalogEntry | undefined;
    if (input.processId) {
      targetProcess = (await processOpsRepository.getProcess(workspace, input.processId))
        ?? (await processOpsRepository.getProcessBySlug(workspace, input.processId));
      if (!targetProcess) {
        throw new WorkspaceError("not_found", `Process "${input.processId}" was not found.`);
      }
    }

    const instances = await processOpsRepository.listProcessInstances(workspace, {
      ...(targetProcess ? { processId: targetProcess.id } : {}),
      ...(input.sinceMs !== undefined ? { from: input.sinceMs } : {}),
      ...(input.untilMs !== undefined ? { to: input.untilMs } : {}),
      limit: 1000,
    });
    const processImportedCases = targetProcess
      ? await repository.listImportedCases(workspace, { processId: targetProcess.id, limit: 1000 })
      : [];

    const allowedCorrelations = targetProcess ? new Set<string>() : undefined;
    const allowedDecisionIds = targetProcess ? new Set<string>() : undefined;
    if (targetProcess && allowedCorrelations && allowedDecisionIds) {
      for (const inst of instances) {
        allowedCorrelations.add(inst.correlationId);
      }
      for (const c of processImportedCases) {
        allowedCorrelations.add(c.caseKey);
        allowedCorrelations.add(c.caseKey.replace(/^case:/, ""));
        for (const dId of extractAllCaseDecisionIds(c)) allowedDecisionIds.add(dId);
      }
    }
    const matchesProcessScope = (opts: { correlationId?: string; decisionId?: string }): boolean => {
      if (!targetProcess || !allowedCorrelations || !allowedDecisionIds) return true;
      if (opts.decisionId && allowedDecisionIds.has(opts.decisionId)) return true;
      if (opts.correlationId) {
        const bare = opts.correlationId.replace(/^case:/, "");
        if (allowedCorrelations.has(opts.correlationId) || allowedCorrelations.has(bare)) return true;
      }
      return false;
    };

    const objectMap = new Map<string, Ocel2Object>();
    const objectTypeAttrNames = new Map<string, Set<string>>();
    const eventTypeAttrNames = new Map<string, Set<string>>();
    const ocelEvents: Ocel2Event[] = [];
    const seenEventIds = new Set<string>();
    const caseIds = new Set<string>();

    const registerObject = (obj: Ocel2Object) => {
      const set = objectTypeAttrNames.get(obj.type) ?? new Set<string>();
      for (const a of obj.attributes ?? []) set.add(a.name);
      objectTypeAttrNames.set(obj.type, set);
      const prev = objectMap.get(obj.id);
      if (!prev) {
        objectMap.set(obj.id, {
          ...obj,
          ...(obj.attributes ? { attributes: [...obj.attributes] } : {}),
          ...(obj.relationships ? { relationships: [...obj.relationships] } : {}),
        });
      } else {
        const mergedAttrs = [...(prev.attributes ?? []), ...(obj.attributes ?? [])];
        const mergedRels = [...(prev.relationships ?? [])];
        for (const r of obj.relationships ?? []) {
          if (!mergedRels.some((x) => x.objectId === r.objectId && x.qualifier === r.qualifier)) {
            mergedRels.push(r);
          }
        }
        objectMap.set(obj.id, {
          ...prev,
          ...(mergedAttrs.length ? { attributes: mergedAttrs } : {}),
          ...(mergedRels.length ? { relationships: mergedRels } : {}),
        });
      }
    };

    const ensureCaseObject = (correlationId: string, timeIso: string, attrs?: Array<{ name: string; value: string }>) => {
      const caseObjId = correlationId.startsWith("case:") ? correlationId : `case:${correlationId}`;
      caseIds.add(caseObjId);
      registerObject({
        id: caseObjId,
        type: "Case",
        attributes: [
          { name: "correlationId", time: timeIso, value: correlationId },
          ...(attrs ?? []).map((a) => ({ name: a.name, time: timeIso, value: a.value })),
        ],
      });
      return caseObjId;
    };

    const registerEvent = (ev: Ocel2Event) => {
      if (seenEventIds.has(ev.id)) return;
      seenEventIds.add(ev.id);
      const set = eventTypeAttrNames.get(ev.type) ?? new Set<string>();
      for (const a of ev.attributes ?? []) set.add(a.name);
      eventTypeAttrNames.set(ev.type, set);
      ocelEvents.push(ev);
    };

    // 1. Readable Decisions & Evidence Items (Z.17 E.13) — strictly caller-rights-filtered via PROJECT_RECORDS_PORT!
    const projectRecordsPort = options.decisions?.();
    const evidencePort = options.decisionEvidence?.();
    const readableDecisionIds = new Set<string>();
    const checkedDecisionAccess = new Map<string, boolean>();
    let decisionCount = 0;
    let evidenceCount = 0;

    const canReadDecisionId = async (decisionId: string): Promise<boolean> => {
      if (readableDecisionIds.has(decisionId)) return true;
      const cached = checkedDecisionAccess.get(decisionId);
      if (cached !== undefined) return cached;
      if (!projectRecordsPort) {
        checkedDecisionAccess.set(decisionId, false);
        return false;
      }
      const found = await projectRecordsPort.getDecision(context, decisionId).catch(() => undefined);
      const allowed = Boolean(found);
      checkedDecisionAccess.set(decisionId, allowed);
      if (allowed) readableDecisionIds.add(decisionId);
      return allowed;
    };

    if (projectRecordsPort) {
      const listed = await projectRecordsPort.listDecisions(context, { limit: 500 }).catch(() => ({ decisions: [] }));
      for (const dec of listed.decisions) {
        readableDecisionIds.add(dec.id);
        checkedDecisionAccess.set(dec.id, true);
        const createdMs = Date.parse(dec.createdAt);
        const decidedAt = dec.choice?.decidedAt;
        const decidedMs = decidedAt ? Date.parse(decidedAt) : undefined;
        if (!inWindow(createdMs) && (decidedMs === undefined || !inWindow(decidedMs))) {
          continue;
        }
        const corrKey = dec.projectId ? `project:${dec.projectId}:decision:${dec.id}` : `decision:${dec.id}`;
        if (targetProcess && allowedCorrelations && allowedDecisionIds) {
          const decProcessMatch =
            dec.typeId === targetProcess.slug
            || dec.typeId === targetProcess.id
            || dec.fields?.processId === targetProcess.id
            || dec.fields?.processSlug === targetProcess.slug
            || allowedDecisionIds.has(dec.id)
            || allowedCorrelations.has(corrKey);
          if (!decProcessMatch) continue;
          allowedDecisionIds.add(dec.id);
          allowedCorrelations.add(corrKey);
        }
        decisionCount += 1;
        const decObjId = `decision:${dec.id}`;
        const ladderSteps = crossSystemOutcomes
          ? await crossSystemOutcomes.listOutcomeSteps(workspace, dec.id).catch(() => [])
          : [];
        const hasConfirmedOutcome = dec.outcomeSteps.some(
          (s) => s.status === "completed" && s.gradedOutcome === "completed_in_business_terms",
        ) || ladderSteps.some(
          (s) => s.status === "reached" && s.gradedOutcome === "completed_in_business_terms" && s.supersededAt === undefined,
        );
        const caseObjId = ensureCaseObject(corrKey, dec.createdAt, [
          ...(dec.departmentId ? [{ name: "departmentId", value: dec.departmentId }] : []),
          ...(hasConfirmedOutcome
            ? [{ name: "outcome_status", value: "completed_in_business_terms" }]
            : []),
        ]);

        const decAttrs: Array<{ name: string; time: string; value: string }> = [
          { name: "decisionId", time: dec.createdAt, value: dec.id },
          { name: "state", time: dec.updatedAt, value: dec.state },
          { name: "scope", time: dec.createdAt, value: dec.scope },
          { name: "reversibility", time: dec.createdAt, value: dec.reversibility },
        ];
        if (dec.typeId) decAttrs.push({ name: "decisionTypeId", time: dec.createdAt, value: dec.typeId });
        if (dec.departmentId) decAttrs.push({ name: "departmentId", time: dec.createdAt, value: dec.departmentId });
        if (dec.choice?.optionId) decAttrs.push({ name: "chosenOptionId", time: decidedAt ?? dec.updatedAt, value: dec.choice.optionId });
        if (!dec.sensitivityLabelId) {
          decAttrs.push({ name: "question", time: dec.createdAt, value: dec.question.slice(0, 200) });
        }

        registerObject({
          id: decObjId,
          type: "Decision",
          attributes: decAttrs,
          relationships: [{ objectId: caseObjId, qualifier: "belongs_to_case" }],
        });

        const ownerActor = formatActor(dec.ownerId);
        if (inWindow(createdMs)) {
          registerEvent({
            id: `ev:decision.opened:${dec.id}`,
            type: "decision.opened",
            time: dec.createdAt,
            attributes: [
              { name: "correlation_id", value: corrKey },
              ...(ownerActor ? [{ name: "org:resource", value: ownerActor }] : []),
              { name: "lifecycle:transition", value: "start" },
              ...(dec.typeId ? [{ name: "decision_type_id", value: dec.typeId }] : []),
            ],
            relationships: [
              { objectId: caseObjId, qualifier: "belongs_to_case" },
              { objectId: decObjId, qualifier: "subject_decision" },
            ],
          });
        }

        if (decidedAt && decidedMs !== undefined && inWindow(decidedMs)) {
          const deciderActor = formatActor(dec.choice?.decidedBy);
          registerEvent({
            id: `ev:decision.decided:${dec.id}`,
            type: "decision.decided",
            time: decidedAt,
            attributes: [
              { name: "correlation_id", value: corrKey },
              ...(deciderActor ? [{ name: "org:resource", value: deciderActor }] : []),
              { name: "lifecycle:transition", value: "complete" },
              ...(dec.choice?.optionId ? [{ name: "chosen_option_id", value: dec.choice.optionId }] : []),
              ...(dec.choice?.optionVersion !== undefined ? [{ name: "chosen_option_version", value: String(dec.choice.optionVersion) }] : []),
            ],
            relationships: [
              { objectId: caseObjId, qualifier: "belongs_to_case" },
              { objectId: decObjId, qualifier: "subject_decision" },
            ],
          });
        }

        for (const step of dec.outcomeSteps) {
          const stepTime = step.recordedAt ?? dec.updatedAt;
          const stepMs = Date.parse(stepTime);
          if (!inWindow(stepMs)) continue;
          registerEvent({
            id: `ev:decision.outcome:${dec.id}:${step.stepKey}`,
            type: "decision.outcome_step",
            time: stepTime,
            attributes: [
              { name: "correlation_id", value: corrKey },
              { name: "step_key", value: step.stepKey },
              { name: "graded_outcome", value: step.gradedOutcome },
              { name: "outcome_status", value: step.gradedOutcome === "completed_in_business_terms" ? "completed_in_business_terms" : "unknown" },
              { name: "lifecycle:transition", value: "complete" },
            ],
            relationships: [
              { objectId: caseObjId, qualifier: "belongs_to_case" },
              { objectId: decObjId, qualifier: "subject_decision" },
            ],
          });
        }
        for (const lStep of ladderSteps) {
          if (lStep.supersededAt !== undefined || !inWindow(lStep.recordedAt)) continue;
          registerEvent({
            id: `ev:decision.outcome:${dec.id}:${lStep.stepKey}`,
            type: "decision.outcome_step",
            time: new Date(lStep.recordedAt).toISOString(),
            attributes: [
              { name: "correlation_id", value: corrKey },
              { name: "step_key", value: lStep.stepKey },
              { name: "graded_outcome", value: lStep.gradedOutcome },
              { name: "outcome_status", value: lStep.status === "reached" && lStep.gradedOutcome === "completed_in_business_terms" ? "completed_in_business_terms" : "unknown" },
              { name: "lifecycle:transition", value: "complete" },
            ],
            relationships: [
              { objectId: caseObjId, qualifier: "belongs_to_case" },
              { objectId: decObjId, qualifier: "subject_decision" },
            ],
          });
        }

        // Evidence items for this readable decision (Z.17 E.13)
        if (evidencePort) {
          const items = await evidencePort.listEvidence(context, dec.id, { limit: 200 }).catch(() => []);
          for (const item of items) {
            const recMs = Date.parse(item.recordedAt);
            if (!inWindow(recMs)) continue;
            evidenceCount += 1;
            const evObjId = `evidence:${item.id}`;
            const evObjAttrs: Array<{ name: string; time: string; value: string }> = [
              { name: "evidenceId", time: item.recordedAt, value: item.id },
              { name: "kind", time: item.recordedAt, value: item.kind },
              { name: "assertion", time: item.recordedAt, value: item.assertion },
              { name: "anchorKind", time: item.recordedAt, value: item.anchor.anchor.kind },
              { name: "sourceResourceType", time: item.recordedAt, value: item.anchor.resource.type },
            ];
            if (item.stance) evObjAttrs.push({ name: "stance", time: item.recordedAt, value: item.stance });
            if (item.gradedOutcome) evObjAttrs.push({ name: "gradedOutcome", time: item.recordedAt, value: item.gradedOutcome });
            if (item.provenance.wasDerivedFrom?.length) {
              evObjAttrs.push({ name: "wasDerivedFrom", time: item.recordedAt, value: item.provenance.wasDerivedFrom.join(",") });
            }

            registerObject({
              id: evObjId,
              type: "EvidenceItem",
              attributes: evObjAttrs,
              relationships: [
                { objectId: decObjId, qualifier: "evidence_for" },
                { objectId: caseObjId, qualifier: "belongs_to_case" },
              ],
            });

            const evAuthor = formatActor(item.authorId);
            registerEvent({
              id: `ev:evidence.recorded:${item.id}`,
              type: "evidence.recorded",
              time: item.recordedAt,
              attributes: [
                { name: "correlation_id", value: corrKey },
                { name: "evidence_kind", value: item.kind },
                { name: "assertion", value: item.assertion },
                ...(evAuthor ? [{ name: "org:resource", value: evAuthor }] : []),
                { name: "lifecycle:transition", value: "complete" },
              ],
              relationships: [
                { objectId: caseObjId, qualifier: "belongs_to_case" },
                { objectId: decObjId, qualifier: "subject_decision" },
                { objectId: evObjId, qualifier: "evidence_item" },
              ],
            });
          }
        }
      }
    }

    // 2. Payload-free ExternalRecordReferences (Y.4 / Y.8)
    let externalReferenceCount = 0;
    if (crossSystemTraces) {
      const refs = await crossSystemTraces.listExternalReferences(workspace, { limit: 1000 });
      for (const ref of refs) {
        if (!inWindow(ref.updatedAt) && !inWindow(ref.createdAt)) continue;
        if (ref.decisionId && !(await canReadDecisionId(ref.decisionId))) {
          continue; // Never leak references belonging to unreadable private decisions
        }
        if (!matchesProcessScope({ correlationId: ref.correlationId, decisionId: ref.decisionId })) {
          continue;
        }
        externalReferenceCount += 1;
        const refObjId = `extref:${ref.id}`;
        const tsIso = new Date(ref.updatedAt).toISOString();
        const rels: Array<{ objectId: string; qualifier: string }> = [];
        const corrKey = ref.correlationId ?? (ref.decisionId ? `decision:${ref.decisionId}` : undefined);
        if (corrKey) {
          const caseObjId = ensureCaseObject(corrKey, tsIso);
          rels.push({ objectId: caseObjId, qualifier: "belongs_to_case" });
        }
        if (ref.decisionId) {
          rels.push({ objectId: `decision:${ref.decisionId}`, qualifier: "referenced_by_decision" });
        }
        registerObject({
          id: refObjId,
          type: "ExternalRecordReference",
          attributes: [
            { name: "connectionId", time: tsIso, value: ref.connectionId },
            { name: "systemName", time: tsIso, value: ref.systemName },
            { name: "recordType", time: tsIso, value: ref.recordType },
            { name: "recordId", time: tsIso, value: ref.recordId },
            { name: "displayLabel", time: tsIso, value: ref.displayLabel },
            ...(ref.lastSeenStatus ? [{ name: "lastSeenStatus", time: tsIso, value: ref.lastSeenStatus }] : []),
            ...(ref.href ? [{ name: "href", time: tsIso, value: ref.href }] : []),
          ],
          ...(rels.length ? { relationships: rels } : {}),
        });
      }

      // 3. Cross-system trace spans (Y.1)
      const spans = await crossSystemTraces.listSpans(workspace, {
        ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
        ...(input.untilMs !== undefined ? { untilMs: input.untilMs } : {}),
        limit: 2000,
      });
      for (const span of spans) {
        if (span.decisionId && !(await canReadDecisionId(span.decisionId))) {
          continue;
        }
        if (!matchesProcessScope({ correlationId: span.correlationId, decisionId: span.decisionId })) {
          continue;
        }
        const timeIso = new Date(span.startedAt).toISOString();
        const caseObjId = ensureCaseObject(span.correlationId, timeIso);
        const rels: Array<{ objectId: string; qualifier: string }> = [
          { objectId: caseObjId, qualifier: "belongs_to_case" },
        ];
        if (span.decisionId) {
          rels.push({ objectId: `decision:${span.decisionId}`, qualifier: "subject_decision" });
        }
        if (span.externalRecord) {
          const extConnId = span.externalRecord.connectionId ?? "external";
          const extRecId = span.externalRecord.recordId ?? span.id;
          const extSysName = span.externalRecord.systemName ?? "External System";
          const extId = `extref:inline:${extConnId}:${extRecId}`;
          registerObject({
            id: extId,
            type: "ExternalRecordReference",
            attributes: [
              { name: "connectionId", time: timeIso, value: extConnId },
              { name: "systemName", time: timeIso, value: extSysName },
              { name: "recordId", time: timeIso, value: extRecId },
              { name: "displayLabel", time: timeIso, value: span.externalRecord.label },
            ],
            relationships: [{ objectId: caseObjId, qualifier: "belongs_to_case" }],
          });
          rels.push({ objectId: extId, qualifier: "external_record" });
          externalReferenceCount += 1;
        }
        registerEvent({
          id: `ev:span:${span.id}`,
          type: span.operationName,
          time: timeIso,
          attributes: [
            { name: "correlation_id", value: span.correlationId },
            { name: "trace_id", value: span.traceId },
            { name: "channel", value: span.channel },
            { name: "direction", value: span.direction },
            { name: "status", value: span.status },
            ...(span.stageTimeClass ? [{ name: "stage_time_class", value: span.stageTimeClass }] : []),
            ...(span.failureClass ? [{ name: "failure_class", value: span.failureClass }] : []),
            ...(span.durationMs !== undefined ? [{ name: "duration_ms", value: String(span.durationMs) }] : []),
            { name: "lifecycle:transition", value: span.status === "pending" ? "start" : "complete" },
          ],
          relationships: rels,
        });
      }
    }

    // 4. Cross-system graded outcomes & stage timings (Y.2 / Y.3)
    if (crossSystemOutcomes) {
      const graded = await crossSystemOutcomes.listGradedOutcomes(workspace, { limit: 1000 });
      for (const g of graded) {
        if (!inWindow(g.recordedAt)) continue;
        if (g.decisionId && !(await canReadDecisionId(g.decisionId))) continue;
        if (!matchesProcessScope({ correlationId: g.correlationId, decisionId: g.decisionId })) continue;
        const timeIso = new Date(g.recordedAt).toISOString();
        const caseObjId = ensureCaseObject(g.correlationId, timeIso, [
          { name: "outcome_status", value: g.gradedOutcome === "completed_in_business_terms" ? "completed_in_business_terms" : "unknown" },
        ]);
        const rels: Array<{ objectId: string; qualifier: string }> = [
          { objectId: caseObjId, qualifier: "belongs_to_case" },
        ];
        if (g.decisionId) rels.push({ objectId: `decision:${g.decisionId}`, qualifier: "subject_decision" });
        registerEvent({
          id: `ev:outcome:${g.id}`,
          type: `outside.outcome.${g.operationId}`,
          time: timeIso,
          attributes: [
            { name: "correlation_id", value: g.correlationId },
            { name: "connection_id", value: g.connectionId },
            { name: "graded_outcome", value: g.gradedOutcome },
            { name: "outcome_status", value: g.gradedOutcome === "completed_in_business_terms" ? "completed_in_business_terms" : "unknown" },
            { name: "lifecycle:transition", value: "complete" },
          ],
          relationships: rels,
        });
      }
    }

    // 5. Workspace outbox events (filtered by caller reader visibility + time window)
    if (events) {
      const outboxEvents = await events.list({
        workspace,
        limit: 1000,
        reader: { id: context.actor.id, kind: context.actor.kind },
      });
      for (const ev of outboxEvents) {
        const tsMs = Date.parse(ev.time);
        if (!inWindow(tsMs)) continue;
        // Skip private decision events for decisions the caller cannot read
        if (ev.type.startsWith("projects.") && ev.subject && !(await canReadDecisionId(ev.subject))) {
          continue;
        }
        const corr = ev.correlationid || ev.id;
        const evDecisionId = ev.resourcetype === "projects.decision" ? ev.subject : undefined;
        if (!matchesProcessScope({ correlationId: corr, decisionId: evDecisionId })) {
          continue;
        }
        const caseObjId = ensureCaseObject(corr, ev.time);
        const actor = formatActor(ev.actorid);
        const rels: Array<{ objectId: string; qualifier: string }> = [
          { objectId: caseObjId, qualifier: "belongs_to_case" },
        ];
        if (ev.subject && ev.resourcetype) {
          const objType = ev.resourcetype === "projects.decision" ? "Decision" : ev.resourcetype;
          const objId = ev.resourcetype === "projects.decision" ? `decision:${ev.subject}` : `${ev.resourcetype}:${ev.subject}`;
          registerObject({
            id: objId,
            type: objType,
            attributes: [{ name: "resourceId", time: ev.time, value: ev.subject }],
            relationships: [{ objectId: caseObjId, qualifier: "belongs_to_case" }],
          });
          rels.push({ objectId: objId, qualifier: "subject" });
        }
        registerEvent({
          id: `ev:outbox:${ev.id}`,
          type: ev.type,
          time: ev.time,
          attributes: [
            { name: "correlation_id", value: corr },
            { name: "module", value: ev.module },
            ...(actor ? [{ name: "org:resource", value: actor }] : []),
            ...(ev.traceparent ? [{ name: "traceparent", value: ev.traceparent }] : []),
            { name: "lifecycle:transition", value: "complete" },
          ],
          relationships: rels,
        });
      }
    }

    // 6. M.2 Process instances & targetProcess imported cases (rights-filtered)
    for (const c of processImportedCases) {
      const cDecisionIds = extractAllCaseDecisionIds(c);
      let allDecisionsReadable = true;
      for (const dId of cDecisionIds) {
        if (!(await canReadDecisionId(dId))) {
          allDecisionsReadable = false;
          break;
        }
      }
      if (!allDecisionsReadable) continue;
      const caseStartIso = c.startedAt !== undefined ? new Date(c.startedAt).toISOString() : new Date(now()).toISOString();
      const caseObjId = ensureCaseObject(c.caseKey, caseStartIso, [
        { name: "processId", value: c.processId },
        { name: "outcome_status", value: c.outcomeStatus },
        ...(c.departmentId ? [{ name: "departmentId", value: c.departmentId }] : []),
      ]);
      for (const obj of c.objects) {
        registerObject({
          id: obj.id,
          type: obj.type,
          ...(obj.attributes
            ? {
                attributes: Object.entries(obj.attributes).map(([k, v]) => ({
                  name: k,
                  time: caseStartIso,
                  value: String(v ?? ""),
                })),
              }
            : {}),
          relationships: [{ objectId: caseObjId, qualifier: "belongs_to_case" }],
        });
      }
      for (const ev of c.events) {
        const evMs = Date.parse(ev.time);
        if (!inWindow(evMs)) continue;
        const actor = formatActor(ev.actor);
        registerEvent({
          id: `ev:imported:${c.id}:${ev.id}`,
          type: ev.activity,
          time: ev.time,
          attributes: [
            { name: "correlation_id", value: c.caseKey },
            { name: "process_id", value: c.processId },
            ...(actor ? [{ name: "org:resource", value: actor }] : []),
            { name: "lifecycle:transition", value: ev.lifecycle ?? "complete" },
          ],
          relationships: [{ objectId: caseObjId, qualifier: "belongs_to_case" }],
        });
      }
    }

    for (const inst of instances) {
      const startIso = new Date(inst.startedAt).toISOString();
      const caseObjId = ensureCaseObject(inst.correlationId, startIso, [
        { name: "processId", value: inst.processId },
        ...(inst.departmentId ? [{ name: "departmentId", value: inst.departmentId }] : []),
        { name: "outcome_status", value: inst.outcome === "completed" ? "completed_in_business_terms" : inst.outcome === "abandoned" ? "failed" : "unknown" },
      ]);
      registerEvent({
        id: `ev:procinst.start:${inst.id}`,
        type: `process.started`,
        time: startIso,
        attributes: [
          { name: "correlation_id", value: inst.correlationId },
          { name: "process_id", value: inst.processId },
          { name: "lifecycle:transition", value: "start" },
        ],
        relationships: [{ objectId: caseObjId, qualifier: "belongs_to_case" }],
      });
      if (inst.completedAt !== undefined && inWindow(inst.completedAt)) {
        registerEvent({
          id: `ev:procinst.end:${inst.id}`,
          type: `process.${inst.outcome}`,
          time: new Date(inst.completedAt).toISOString(),
          attributes: [
            { name: "correlation_id", value: inst.correlationId },
            { name: "process_id", value: inst.processId },
            { name: "outcome", value: inst.outcome },
            { name: "outcome_status", value: inst.outcome === "completed" ? "completed_in_business_terms" : inst.outcome === "abandoned" ? "failed" : "unknown" },
            { name: "lifecycle:transition", value: "complete" },
          ],
          relationships: [{ objectId: caseObjId, qualifier: "belongs_to_case" }],
        });
      }
    }

    // Sort events chronologically for deterministic output
    ocelEvents.sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id));

    const objectTypes: Ocel2ObjectType[] = [...objectTypeAttrNames.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, attrs]) => ({
        name,
        attributes: [...attrs].sort().map((attrName): Ocel2AttributeDefinition => ({ name: attrName, type: "string" })),
      }));

    const eventTypes: Ocel2EventType[] = [...eventTypeAttrNames.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, attrs]) => ({
        name,
        attributes: [...attrs].sort().map((attrName): Ocel2AttributeDefinition => ({ name: attrName, type: "string" })),
      }));

    const objects = [...objectMap.values()].sort((a, b) => a.id.localeCompare(b.id));

    return {
      log: { objectTypes, eventTypes, objects, events: ocelEvents },
      caseCount: caseIds.size,
      decisionCount,
      evidenceCount,
      externalReferenceCount,
      deidentified,
      warnings,
      logName: targetProcess?.name ?? `workspace-${workspace}`,
    };
  }

  // ---------------------------------------------------------------------------
  // 1. Export (OCEL 2.0 JSON, OCEL 2.0 SQLite, XES, stated-partial BPMN 2.0)
  // ---------------------------------------------------------------------------

  async function exportStandards(
    context: ExecutionContext,
    input: ProcessStandardsExportInput,
  ): Promise<ProcessStandardsExportResult> {
    await requirePrivilege(
      context,
      ["models.process.manage", "models.learning.manage"],
      "Requires models.process.manage privilege to export process standards files.",
    );

    const generatedAt = new Date(now()).toISOString();

    if (input.format === "bpmn2") {
      let exported: ReturnType<typeof exportOpenWorkflowToBpmn2>;
      let fileBase = "process";
      let exportedResourceId: string | undefined;

      if (input.flowId) {
        const capReg = options.capabilities?.();
        if (!capReg) {
          throw new WorkspaceError("unavailable", "Capability registry is unavailable to read the flow for BPMN 2.0 export.");
        }
        const flowView = await capReg.execute("automation.flow.get", { id: input.flowId }, context) as {
          id?: string;
          name?: string;
          definition?: Record<string, unknown>;
        };
        const definition = flowView?.definition ?? (flowView as unknown as Record<string, unknown>);
        if (!definition || typeof definition !== "object") {
          throw new WorkspaceError("not_found", `Flow "${input.flowId}" could not be read for BPMN 2.0 export.`);
        }
        const flowName = flowView?.name
          ?? (definition.document && typeof definition.document === "object" && typeof (definition.document as Record<string, unknown>).name === "string"
            ? String((definition.document as Record<string, unknown>).name)
            : input.flowId);
        exported = exportOpenWorkflowToBpmn2(input.flowId, flowName, definition);
        fileBase = slugifyProcessName(flowName);
        exportedResourceId = input.flowId;
      } else {
        const proc = input.processId
          ? ((await processOpsRepository.getProcess(context.workspace, input.processId))
            ?? (await processOpsRepository.getProcessBySlug(context.workspace, input.processId)))
          : (await processOpsRepository.listProcesses(context.workspace))[0];
        if (!proc) {
          throw new WorkspaceError("not_found", "Specify a flowId or processId (or register a process) to export BPMN 2.0.");
        }
        exported = exportProcessCatalogToBpmn2(proc);
        fileBase = slugifyProcessName(proc.slug);
        exportedResourceId = proc.id;
      }

      const byteLength = Buffer.byteLength(exported.xml, "utf8");
      await writeAudit(context, "models.process.standards.export", `bpmn2:partial:${exported.nodeCount}`, exportedResourceId);
      await events?.publish(context, "models.process.standards.exported", {
        format: "bpmn2",
        ...(input.processId ? { processId: input.processId } : {}),
        ...(input.flowId ? { flowId: input.flowId } : {}),
        eventCount: exported.nodeCount,
        objectCount: exported.flowCount,
        caseCount: 0,
        partial: true,
      }, { subject: exportedResourceId }).catch(() => undefined);

      return {
        format: "bpmn2",
        contentType: "application/xml",
        fileName: `${fileBase}.bpmn`,
        encoding: "utf8",
        content: exported.xml,
        byteLength,
        eventCount: exported.nodeCount,
        objectCount: exported.flowCount,
        caseCount: 0,
        decisionCount: 0,
        evidenceCount: 0,
        externalReferenceCount: 0,
        deidentified: true,
        partial: true,
        omittedFeatures: exported.omittedFeatures,
        warnings: [
          "BPMN 2.0 export is stated as partial: Open Workflow DSL 1.0 remains the native executable flow format.",
        ],
        generatedAt,
      };
    }

    const assembled = await assembleWorkspaceOcel2(context, {
      processId: input.processId,
      sinceMs: input.sinceMs,
      untilMs: input.untilMs,
      includePersonalData: input.includePersonalData,
    });
    const baseSlug = slugifyProcessName(assembled.logName);

    let content: string;
    let contentType: string;
    let fileName: string;
    let encoding: "utf8" | "base64";
    let byteLength: number;

    if (input.format === "ocel2_json") {
      content = serializeOcel2Json(assembled.log);
      contentType = "application/json";
      fileName = `${baseSlug}-ocel2.json`;
      encoding = "utf8";
      byteLength = Buffer.byteLength(content, "utf8");
    } else if (input.format === "ocel2_sqlite") {
      const buf = exportOcel2SqliteBuffer(assembled.log);
      content = buf.toString("base64");
      contentType = "application/vnd.sqlite3";
      fileName = `${baseSlug}-ocel2.sqlite`;
      encoding = "base64";
      byteLength = buf.length;
    } else {
      const xes = exportOcel2ToXes(assembled.log, assembled.logName);
      content = xes.xml;
      contentType = "application/xml";
      fileName = `${baseSlug}.xes`;
      encoding = "utf8";
      byteLength = Buffer.byteLength(content, "utf8");
    }

    await writeAudit(context, "models.process.standards.export", `${input.format}:events=${assembled.log.events.length}`, input.processId);
    await events?.publish(context, "models.process.standards.exported", {
      format: input.format,
      ...(input.processId ? { processId: input.processId } : {}),
      eventCount: assembled.log.events.length,
      objectCount: assembled.log.objects.length,
      caseCount: assembled.caseCount,
      partial: false,
    }, { subject: input.processId }).catch(() => undefined);

    return {
      format: input.format,
      contentType,
      fileName,
      encoding,
      content,
      byteLength,
      eventCount: assembled.log.events.length,
      objectCount: assembled.log.objects.length,
      caseCount: assembled.caseCount,
      decisionCount: assembled.decisionCount,
      evidenceCount: assembled.evidenceCount,
      externalReferenceCount: assembled.externalReferenceCount,
      deidentified: assembled.deidentified,
      partial: false,
      omittedFeatures: [],
      warnings: assembled.warnings,
      generatedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Import (OCEL 2.0 JSON, OCEL 2.0 SQLite, XES, BPMN 2.0)
  // ---------------------------------------------------------------------------

  async function importStandards(
    context: ExecutionContext,
    input: ProcessStandardsImportInput,
  ): Promise<ProcessStandardsImportResult> {
    await requirePrivilege(
      context,
      ["models.process.manage"],
      "Requires models.process.manage privilege to import process logs or BPMN diagrams.",
    );

    const sourceName = input.sourceName.trim();
    if (!sourceName) {
      throw new WorkspaceError("invalid_input", "sourceName is required.");
    }
    if (typeof input.payload !== "string" || !input.payload.trim()) {
      throw new WorkspaceError("invalid_input", "payload is required.");
    }

    const at = now();
    const importId = `psimp_${randomUUID()}`;
    const workspaceId = context.workspace;

    // Optional workspace ontology types from ONTOLOGY_INFO port
    const extraOntologyTypes = new Set<string>();
    const ontologyPort = options.ontology?.();
    if (ontologyPort?.activeVersion) {
      const info = await ontologyPort.activeVersion(workspaceId).catch(() => ({ version: 0, types: [] as string[] }));
      for (const t of info.types) {
        if (typeof t === "string" && t.trim()) extraOntologyTypes.add(t.trim());
      }
    }

    let derivedName = input.processName?.trim() || sourceName.replace(/\.(?:json|sqlite|db|xes|bpmn|xml)$/i, "") || "Imported Process";
    let sourceKind: "discovered" | "declared" = "discovered";
    let steps: ProcessStepDefinition[] = [];
    let eventCount = 0;
    let objectCount = 0;
    let caseRecords: ProcessImportedCaseRecord[] = [];
    let ontologyMappings: Array<{ sourceType: string; ontologyType: string; count: number }> = [];
    const warnings: string[] = [];

    if (input.format === "ocel2_json" || input.format === "ocel2_sqlite") {
      const parsed = input.format === "ocel2_json"
        ? parseOcel2Json(input.payload)
        : parseOcel2SqliteBuffer(decodeBase64Strict(input.payload));
      warnings.push(...parsed.warnings);
      const derived = deriveCasesAndStepsFromOcel2(parsed.log, extraOntologyTypes);
      warnings.push(...derived.warnings);
      steps = derived.steps;
      eventCount = parsed.log.events.length;
      objectCount = parsed.log.objects.length;
      ontologyMappings = derived.ontologyMappings;
      caseRecords = derived.cases.map((c, idx) => ({
        id: `pscase_${randomUUID()}_${idx}`,
        workspaceId,
        importId,
        processId: "", // filled after process catalog upsert
        caseKey: c.caseKey,
        events: c.events,
        objects: c.objects,
        outcomeStatus: c.outcomeStatus,
        ...(c.startedAt !== undefined ? { startedAt: c.startedAt } : {}),
        ...(c.endedAt !== undefined ? { endedAt: c.endedAt } : {}),
        actors: c.actors,
        ...(c.departmentId ? { departmentId: c.departmentId } : {}),
        ...(c.metadata ? { metadata: c.metadata } : {}),
      }));
    } else if (input.format === "xes") {
      const parsed = parseXesXml(input.payload);
      if (!input.processName?.trim() && parsed.logName) derivedName = parsed.logName;
      warnings.push(...parsed.warnings);
      steps = parsed.steps;
      eventCount = parsed.eventCount;
      objectCount = parsed.cases.length;
      ontologyMappings = parsed.cases.length ? [{ sourceType: "Case", ontologyType: "Case", count: parsed.cases.length }] : [];
      caseRecords = parsed.cases.map((c, idx) => ({
        id: `pscase_${randomUUID()}_${idx}`,
        workspaceId,
        importId,
        processId: "",
        caseKey: c.caseKey,
        events: c.events,
        objects: c.objects,
        outcomeStatus: c.outcomeStatus,
        ...(c.startedAt !== undefined ? { startedAt: c.startedAt } : {}),
        ...(c.endedAt !== undefined ? { endedAt: c.endedAt } : {}),
        actors: c.actors,
        ...(c.departmentId ? { departmentId: c.departmentId } : {}),
        ...(c.metadata ? { metadata: c.metadata } : {}),
      }));
    } else {
      const model = parseBpmn2Xml(input.payload);
      if (!input.processName?.trim() && model.name) derivedName = model.name;
      sourceKind = "declared";
      warnings.push(...model.warnings);
      steps = bpmn2ModelToProcessSteps(model);
      eventCount = model.nodes.length;
      objectCount = model.sequenceFlows.length;
    }

    const slug = slugifyProcessName(input.processSlug?.trim() || derivedName);
    const existingProc = await processOpsRepository.getProcessBySlug(workspaceId, slug);
    const processEntry: ProcessCatalogEntry = existingProc
      ? {
          ...existingProc,
          name: input.processName?.trim() || existingProc.name,
          sourceKind: sourceKind === "declared" ? "declared" : existingProc.sourceKind,
          steps: sourceKind === "declared" ? steps : mergeProcessSteps(existingProc.steps, steps),
          updatedAt: at,
        }
      : {
          id: `proc_${randomUUID()}`,
          workspace: workspaceId,
          slug,
          name: derivedName,
          sourceKind,
          sourceRefId: importId,
          slo: {},
          steps,
          createdAt: at,
          updatedAt: at,
        };

    await processOpsRepository.putProcess(processEntry);

    for (const c of caseRecords) {
      c.processId = processEntry.id;
    }

    const importRecord: ProcessStandardsImportRecord = {
      id: importId,
      workspaceId,
      format: input.format,
      sourceName,
      processId: processEntry.id,
      eventCount,
      objectCount,
      caseCount: caseRecords.length,
      warnings,
      importedBy: context.actor.id,
      importedAt: at,
    };

    await repository.atomically(async (store) => {
      await store.putImport(importRecord);
      if (caseRecords.length) {
        await store.putImportedCases(caseRecords);
      }
    });

    await writeAudit(context, "models.process.standards.import", `${input.format}:cases=${caseRecords.length}`, processEntry.id);
    await events?.publish(context, "models.process.standards.imported", {
      importId: importRecord.id,
      format: input.format,
      processId: processEntry.id,
      sourceName,
      eventCount,
      objectCount,
      caseCount: caseRecords.length,
      warningCount: warnings.length,
    }, { subject: processEntry.id }).catch(() => undefined);
    await events?.publish(context, "models.process.updated", {
      processId: processEntry.id,
      slug: processEntry.slug,
      action: sourceKind === "declared" ? "registered" : "discovered",
    }, { subject: processEntry.id }).catch(() => undefined);

    return {
      importRecord,
      process: {
        id: processEntry.id,
        slug: processEntry.slug,
        name: processEntry.name,
        sourceKind: processEntry.sourceKind,
        stepCount: processEntry.steps.length,
      },
      ontologyMappings,
      warnings,
    };
  }

  // ---------------------------------------------------------------------------
  // 3. List Imports
  // ---------------------------------------------------------------------------

  async function listImports(
    context: ExecutionContext,
    input: ProcessStandardsListImportsInput = {},
  ): Promise<{ imports: ProcessStandardsImportRecord[] }> {
    await requirePrivilege(
      context,
      ["models.process.manage", "models.learning.manage"],
      "Requires models.process.manage privilege to list process imports.",
    );
    const imports = await repository.listImports(context.workspace, {
      ...(input.format ? { format: input.format } : {}),
      ...(input.processId ? { processId: input.processId } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    });
    return { imports };
  }

  // ---------------------------------------------------------------------------
  // 4. Y.10 Process Context & Confirmed-Success Examples for the Secretary
  // ---------------------------------------------------------------------------

  const processContextPort: ProcessContextPort = {
    async getProcessContext(context: ExecutionContext, input: ProcessContextRequest): Promise<ProcessContextResult> {
      if (context.role === "guest") {
        throw new WorkspaceError("forbidden", "Guests cannot query organization process context.");
      }
      const workspaceId = context.workspace;
      const limit = Math.max(1, Math.min(input.limit ?? 5, 20));
      const queryTokens = tokenizeQuery(input.query);
      const allProcesses = await processOpsRepository.listProcesses(workspaceId);

      // 1. Resolve matching process entry
      let matchedProcess: ProcessCatalogEntry | undefined;
      if (input.processId) {
        matchedProcess = allProcesses.find((p) => p.id === input.processId || p.slug === input.processId);
      }
      if (!matchedProcess && input.processSlug) {
        matchedProcess = allProcesses.find((p) => p.slug === input.processSlug);
      }
      if (!matchedProcess && queryTokens.length > 0) {
        let bestScore = 0;
        for (const proc of allProcesses) {
          const hay = `${proc.name} ${proc.slug} ${proc.steps.map((s) => `${s.name} ${s.id} ${s.role ?? ""}`).join(" ")}`;
          const score = scoreOverlap(queryTokens, hay);
          if (score > bestScore) {
            bestScore = score;
            matchedProcess = proc;
          }
        }
      }

      const usualPath: ProcessContextStepSummary[] = matchedProcess
        ? matchedProcess.steps.map((s) => {
            const role = s.role ? safeRoleLabel(s.role) : undefined;
            return {
              id: s.id,
              name: s.name,
              app: s.app,
              ...(role ? { role } : {}),
              transitionsTo: [...s.transitionsTo],
            };
          })
        : [];

      // 2. Locate current step & typical next steps
      let currentStep: ProcessContextStepSummary | undefined;
      if (input.currentStep && usualPath.length > 0) {
        const target = input.currentStep.trim().toLowerCase();
        const targetSlug = slugifyProcessName(target);
        currentStep = usualPath.find(
          (s) => s.id.toLowerCase() === target || s.name.toLowerCase() === target || slugifyProcessName(s.name) === targetSlug,
        ) ?? usualPath.find(
          (s) => s.name.toLowerCase().includes(target) || s.id.toLowerCase().includes(target),
        );
      }

      let typicalNextSteps: ProcessContextStepSummary[] = [];
      if (currentStep) {
        const byId = new Map(usualPath.map((s) => [s.id, s]));
        const viaTransitions = currentStep.transitionsTo
          .map((id) => byId.get(id))
          .filter((s): s is ProcessContextStepSummary => Boolean(s));
        if (viaTransitions.length > 0) {
          typicalNextSteps = viaTransitions;
        } else {
          const idx = usualPath.findIndex((s) => s.id === currentStep!.id);
          if (idx >= 0 && idx + 1 < usualPath.length) {
            typicalNextSteps = [usualPath[idx + 1]!];
          }
        }
      } else if (usualPath.length > 0) {
        typicalNextSteps = [usualPath[0]!];
      }

      const typicalRoles = [...new Set(
        usualPath.map((s) => s.role).filter((r): r is string => Boolean(r)),
      )];

      // 3. Gather rights-filtered past cases ending STRICTLY in `completed_in_business_terms` (Y.9)
      const projectRecordsPort = options.decisions?.();
      const callerIsOrgAdmin = isUnrestrictedOrgAdmin(context);
      let callerDepartmentIds: Set<string> | undefined;
      const getCallerDepartments = async (): Promise<Set<string>> => {
        if (callerDepartmentIds) return callerDepartmentIds;
        const depts = new Set<string>();
        if (memberships?.departmentChain) {
          const chain = await memberships.departmentChain(workspaceId, { user: context.actor.id }).catch(() => []);
          for (const d of chain) {
            if (typeof d === "string" && d.trim()) depts.add(d.trim());
          }
        }
        if (memberships?.memberProfiles) {
          const profiles = await memberships.memberProfiles(workspaceId, [context.actor.id]).catch(() => undefined);
          const primary = profiles?.get(context.actor.id)?.primaryDepartmentId;
          if (typeof primary === "string" && primary.trim()) depts.add(primary.trim());
        }
        callerDepartmentIds = depts;
        return depts;
      };

      const examples: ProcessContextExampleCase[] = [];
      let excludedNonConfirmedCount = 0;
      let excludedUnauthorizedCount = 0;

      // Source A: Imported process cases (`process_imported_cases`)
      const rawImportedCases = await repository.listImportedCases(workspaceId, {
        ...(matchedProcess ? { processId: matchedProcess.id } : {}),
        ...(input.departmentId ? { departmentId: input.departmentId } : {}),
        limit: 500,
      });

      for (const c of rawImportedCases) {
        if (c.outcomeStatus !== "completed_in_business_terms") {
          excludedNonConfirmedCount += 1;
          continue;
        }
        const meta = c.metadata ?? {};
        // Enforce live read rights on EVERY referenced workspace decision (metadata, objects, and events).
        const referencedDecisionIds = extractAllCaseDecisionIds(c);
        if (referencedDecisionIds.length > 0) {
          if (!projectRecordsPort) {
            excludedUnauthorizedCount += 1;
            continue;
          }
          let allReadable = true;
          for (const dId of referencedDecisionIds) {
            const readable = await projectRecordsPort.getDecision(context, dId).catch(() => undefined);
            if (!readable) {
              allReadable = false;
              break;
            }
          }
          if (!allReadable) {
            excludedUnauthorizedCount += 1;
            continue;
          }
        }
        const linkedDecisionId = referencedDecisionIds[0];
        // Enforce explicit restricted metadata / allowedUserIds
        if (meta.restricted === true) {
          const allowed = Array.isArray(meta.allowedUserIds) ? (meta.allowedUserIds as unknown[]).map(String) : [];
          if (!callerIsOrgAdmin && !allowed.includes(context.actor.id)) {
            excludedUnauthorizedCount += 1;
            continue;
          }
        }
        if (meta.departmentRestricted === true && c.departmentId && !callerIsOrgAdmin) {
          const depts = await getCallerDepartments();
          if (!depts.has(c.departmentId)) {
            excludedUnauthorizedCount += 1;
            continue;
          }
        }

        const stepNames = c.events.map((e) => e.activity);
        const hay = `${c.caseKey} ${stepNames.join(" ")} ${c.objects.map((o) => `${o.type} ${o.ontologyType ?? ""}`).join(" ")}`;
        const score = queryTokens.length
          ? scoreOverlap(queryTokens, hay)
          : currentStep && stepNames.some((s) => slugifyProcessName(s) === slugifyProcessName(currentStep!.name))
            ? 0.9
            : 0.7;
        if (queryTokens.length > 0 && !matchedProcess && score === 0) continue;

        const safeRoles = [...new Set(c.actors.map(safeRoleLabel).filter((r): r is string => Boolean(r)))];
        const durationMs = c.startedAt !== undefined && c.endedAt !== undefined && c.endedAt >= c.startedAt
          ? c.endedAt - c.startedAt
          : undefined;

        examples.push({
          caseId: c.id,
          caseKey: c.caseKey,
          source: "imported",
          outcomeStatus: "completed_in_business_terms",
          summary: `${c.caseKey}: ${stepNames.join(" -> ") || "completed"}`,
          steps: stepNames,
          roles: safeRoles,
          ...(c.startedAt !== undefined ? { startedAt: new Date(c.startedAt).toISOString() } : {}),
          ...(c.endedAt !== undefined ? { endedAt: new Date(c.endedAt).toISOString() } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(linkedDecisionId ? { decisionId: linkedDecisionId } : {}),
          similarityScore: score,
        });
      }

      // Source B: Live workspace decisions strictly visible to caller (`PROJECT_RECORDS_PORT` enforces live rights!)
      if (projectRecordsPort) {
        const listed = await projectRecordsPort.listDecisions(context, {
          ...(input.departmentId ? { departmentId: input.departmentId } : {}),
          limit: 200,
        }).catch(() => ({ decisions: [] }));

        const gradedByDecision = new Map<string, Set<string>>();
        if (crossSystemOutcomes) {
          const allGraded = await crossSystemOutcomes.listGradedOutcomes(workspaceId, { limit: 1000 });
          for (const g of allGraded) {
            if (!g.decisionId || g.supersededAt !== undefined) continue;
            const set = gradedByDecision.get(g.decisionId) ?? new Set<string>();
            set.add(g.gradedOutcome);
            gradedByDecision.set(g.decisionId, set);
          }
        }

        const alreadyLinked = new Set(examples.map((e) => e.decisionId).filter((id): id is string => Boolean(id)));
        for (const dec of listed.decisions) {
          if (alreadyLinked.has(dec.id)) continue;
          const ladderSteps = crossSystemOutcomes
            ? await crossSystemOutcomes.listOutcomeSteps(workspaceId, dec.id).catch(() => [])
            : [];
          const hasConfirmedLadder = dec.outcomeSteps.some(
            (s) => s.status === "completed" && s.gradedOutcome === "completed_in_business_terms",
          ) || ladderSteps.some(
            (s) => s.status === "reached" && s.gradedOutcome === "completed_in_business_terms" && s.supersededAt === undefined,
          );
          const hasConfirmedOutside = gradedByDecision.get(dec.id)?.has("completed_in_business_terms") ?? false;
          if (!hasConfirmedLadder && !hasConfirmedOutside) {
            excludedNonConfirmedCount += 1;
            continue;
          }

          const hay = `${dec.question} ${dec.typeId ?? ""} ${dec.choice?.rationale ?? ""} ${dec.outcomeSteps.map((s) => s.label ?? s.stepKey).join(" ")} ${ladderSteps.map((s) => s.label).join(" ")}`;
          const processTokens = matchedProcess ? tokenizeQuery(`${matchedProcess.name} ${matchedProcess.slug}`) : [];
          const combinedTokens = queryTokens.length ? queryTokens : processTokens;
          const score = combinedTokens.length ? scoreOverlap(combinedTokens, hay) : 0.7;
          if (combinedTokens.length > 0 && score === 0) continue;

          const startMs = Date.parse(dec.createdAt);
          const confirmedStepTime = dec.outcomeSteps.find((s) => s.gradedOutcome === "completed_in_business_terms")?.recordedAt
            ?? (() => {
              const ls = ladderSteps.find((s) => s.status === "reached" && s.gradedOutcome === "completed_in_business_terms" && s.supersededAt === undefined);
              return ls ? new Date(ls.recordedAt).toISOString() : undefined;
            })();
          const endStr = confirmedStepTime ?? dec.choice?.decidedAt ?? dec.updatedAt;
          const endMs = Date.parse(endStr);
          const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : undefined;
          const chosenOpt = dec.choice?.optionId ? dec.options.find((o) => o.id === dec.choice!.optionId) : undefined;
          const stepLabels: string[] = [
            "Decision opened",
            ...(dec.choice?.decidedAt ? [`Decided${chosenOpt ? `: ${chosenOpt.title}` : ""}`] : []),
            ...dec.outcomeSteps.filter((s) => s.status === "completed").map((s) => s.label ?? s.stepKey),
            ...ladderSteps.filter((s) => s.status === "reached" && s.supersededAt === undefined).map((s) => s.label),
          ];

          examples.push({
            caseId: `decision:${dec.id}`,
            caseKey: dec.id,
            source: "workspace_decision",
            outcomeStatus: "completed_in_business_terms",
            summary: `${dec.question}${chosenOpt ? ` -> ${chosenOpt.title}` : ""}`,
            steps: stepLabels,
            roles: [],
            startedAt: dec.createdAt,
            endedAt: endStr,
            ...(durationMs !== undefined ? { durationMs } : {}),
            decisionId: dec.id,
            similarityScore: score,
          });
        }
      }

      examples.sort((a, b) =>
        b.similarityScore - a.similarityScore
        || (b.endedAt ?? "").localeCompare(a.endedAt ?? "")
        || a.caseId.localeCompare(b.caseId));
      const topExamples = examples.slice(0, limit);

      const matched = Boolean(matchedProcess || topExamples.length > 0);
      const guidanceParts: string[] = [];
      if (matchedProcess) {
        guidanceParts.push(`Process "${matchedProcess.name}" has ${usualPath.length} catalogued step(s).`);
        if (currentStep) {
          const nextNames = typicalNextSteps.map((s) => s.name).join(", ");
          guidanceParts.push(
            nextNames
              ? `From "${currentStep.name}", typical next step(s): ${nextNames}.`
              : `"${currentStep.name}" is a terminal step on the usual path.`,
          );
        } else if (usualPath.length > 0) {
          guidanceParts.push(`Usual path: ${usualPath.map((s) => s.name).join(" -> ")}.`);
        }
        if (typicalRoles.length > 0) {
          guidanceParts.push(`Typical roles: ${typicalRoles.join(", ")}.`);
        }
      } else {
        guidanceParts.push("No catalogued process matched this query yet.");
      }
      guidanceParts.push(
        topExamples.length > 0
          ? `Found ${topExamples.length} confirmed-success past case(s) (strictly completed_in_business_terms; non-confirmed and unauthorized cases excluded).`
          : "No confirmed-success (completed_in_business_terms) past cases visible to you matched this query.",
      );

      return {
        matched,
        ...(matchedProcess
          ? {
              process: {
                id: matchedProcess.id,
                slug: matchedProcess.slug,
                name: matchedProcess.name,
                sourceKind: matchedProcess.sourceKind,
              },
            }
          : {}),
        usualPath,
        ...(currentStep ? { currentStep } : {}),
        typicalNextSteps,
        typicalRoles,
        similarSuccessfulCases: topExamples,
        excludedNonConfirmedCount,
        excludedUnauthorizedCount,
        guidance: guidanceParts.join(" "),
        modelRequired: false,
      };
    },
  };

  return {
    exportStandards,
    importStandards,
    listImports,
    processContextPort,
  };
}

export type ProcessStandardsService = ReturnType<typeof createProcessStandardsService>;
