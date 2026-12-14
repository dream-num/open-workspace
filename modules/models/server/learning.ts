import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  DEFAULT_DEIDENTIFICATION_RULES, DEFAULT_LEARNING_EMPLOYEE_NOTICE, LEARNING_AUDIENCES, LEARNING_CAPTURE_KINDS,
  LEARNING_CAPTURE_MODES, LEARNING_DATASET_KINDS, LEARNING_EVALUATION_STATUSES, LEARNING_EXPORT_FORMATS,
  LEARNING_EXPORT_STATUSES, LEARNING_EXPORT_TARGETS, LEARNING_OUTCOMES, LEARNING_POLICY_SCOPES,
  LEARNING_RELEASE_STATUSES, LEARNING_ROLLOUT_STATUSES, LEARNING_SAMPLE_REVIEW_STATUSES,
  learningExportRoutes,
  type DeidentificationRules, type LearningAffectedRelease, type LearningApprovalStep, type LearningCapture,
  type LearningCaptureContent, type LearningCaptureMode, type LearningCapturePolicy, type LearningDatasetDefinition,
  type LearningDatasetKind, type LearningEmployeeNotice, type LearningErasureRecord, type LearningExportFormat,
  type LearningExportJob, type LearningExportTarget, type LearningExportTargetConfig, type LearningModelRef,
  type LearningOutcome, type LearningPolicyScope, type LearningRelease, type LearningReleaseSample,
  type LearningReleaseStats, type LearningSamplePayload, type LearningSensitivityTag, type ModelEvaluationItem,
  type ModelEvaluationMetrics, type ModelEvaluationRecord, type ModelRolloutRule, type TrlMessage,
} from "@open-workspace/core/learning";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { agentCall } from "@open-workspace/server-core/agents";
import { recordedFirst, Unrecorded, type AuditRepository } from "@open-workspace/server-core/audit";
import { contextFor, type Capability } from "@open-workspace/server-core/capabilities";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import { createZipArchive } from "@open-workspace/server-core/data-export";
import type { Events } from "@open-workspace/server-core/events";
import { suiteDisabledReason, type FeatureSuitesService } from "@open-workspace/server-core/feature-suites";
import type { KnowledgeErasurePort } from "@open-workspace/server-core/knowledge";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";
import type { DecisionTraceExportPort } from "@open-workspace/server-core/decisions";
import type {
  LearningCapturePort, LearningGovernancePort, LearningS3Uploader, OntologyInfoPort,
  RecordAiOutcomeInput, RecordCaptureResult, RecordTrajectoryInput,
} from "@open-workspace/server-core/learning";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { NO_MODEL_CONFIGURED_REASON, type GenerateInput, type GenerateResult } from "@open-workspace/server-core/models";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { applyComplementarySuppression, getMinimumGroupSize, smallGroupMessage, suppressSmallGroup, type MinimumGroupSizeService } from "@open-workspace/server-core/privacy";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import type { BlobStores } from "@open-workspace/server-core/storage";
import { checkAddress, guardedLookup } from "@open-workspace/server-core/subscriptions/webhooks";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { hasConfiguredModel, type DeclaredUse } from "./calls.ts";
import { deidentifySamplePayload, deidentifyText, type DeidentificationContext } from "./learning-deidentify.ts";
import { buildLearningExportPackage } from "./learning-export-format.ts";
import { createDecisionTraceDatasetCapabilities } from "./decision-trace-dataset.ts";
import type { LearningRepository } from "./learning-repository.ts";
import { presetOf } from "./presets.ts";
import { failureOf, providerFor as sdkProvider, type Endpoint, type Provider } from "./providers/index.ts";
import type { ModelRef, ModelsRepository } from "./repository.ts";

/*
 * BP54: Learning Data for Organization's Own Models (modules/models/server/learning.ts).
 *
 * Implements the complete learning loop inside `modules/models` (everything except training itself):
 * 1. Layered capture policy (structure-only default ON; content capture default OFF per app & department)
 *    plus employee Settings notice and self-service opt-out.
 * 2. Dataset definitions & release builds across all 5 dataset kinds (`trajectories`, `preference_pairs`,
 *    `cited_qa`, `org_style`, `eval_set`) with provider-terms filter, audience filter, BP21 holds/deletions,
 *    BP30 sensitivity labels, erasure/opt-out exclusions, ontology-type de-identification, and human review queue.
 * 3. Queued standard export packaging (TRL JSONL / lossless OpenAI DPO + Croissant-RAI JSON-LD + HF Dataset Card
 *    + SHA256SUMS) to direct download, S3-compatible bucket, private Hugging Face Hub repo, or provider upload API.
 * 4. Erasure rights tracking all affected & already-exported releases and generating admin notices.
 * 5. Side-by-side model evaluation on fixed eval releases + gradual per-use/per-department rollout & instant rollback.
 */

const EXPORT_AREA = "learning-exports";
const EXPORT_S3_AREA = "learning-exports-s3";
const EXPORT_QUEUE = "models.learning.export";
const EXPORT_TASK = "models.learning.export.run";
const RESTRICTED_LABEL_RE = /\b(confidential|restricted|secret|private|internal[_\s-]?only|do[_\s-]?not[_\s-]?train|no[_\s-]?train|non[_\s-]?trainable|pii)\b/i;
const ID_SAFE = /^[A-Za-z0-9_-]{1,128}$/;
const S3_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const S3_PREFIX_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const S3_REGION_RE = /^[a-z0-9-]{1,64}$/i;
const MAX_UPLOAD_RESPONSE_BYTES = 64 * 1024;
const EXTERNAL_UPLOAD_TIMEOUT_MS = 60_000;
const MAX_INLINE_EVAL_SAMPLES = 25;

export interface LearningServiceOptions {
  network?: import("./network.ts").ModelNetwork;
  repository: LearningRepository;
  modelsRepository: ModelsRepository;
  secrets: SecretStore;
  tasks: Tasks;
  audit: AuditRepository;
  events?: Events;
  notifications?: Notifications;
  featureSuites?: FeatureSuitesService;
  adminPrivileges?: AdminPrivilegeService;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  memberships?: Memberships;
  retention?: RetentionPort;
  ontology?: () => OntologyInfoPort | undefined;
  governance?: LearningGovernancePort;
  knowledgeErasure?: () => KnowledgeErasurePort | undefined;
  aiFeedback?: () => AiFeedbackPort | undefined;
  decisionTraceExport?: () => DecisionTraceExportPort | undefined;
  blobs?: BlobStores;
  s3Uploader?: LearningS3Uploader;
  declaredUses?: ReadonlyMap<string, DeclaredUse>;
  roleModelForUse?(workspace: string, use: DeclaredUse): Promise<{ model?: ModelRef }>;
  evaluateModel?(ref: ModelRef, input: GenerateInput, context: ExecutionContext): Promise<GenerateResult>;
  recordConsentAck?(ack: {
    workspace: string;
    departmentId: string;
    acknowledgedBy: string;
    euWorksCouncilConfirmed: boolean;
    jpAppiNoticeConfirmed: boolean;
    acknowledgedAt: number;
  }): Promise<void>;
  runsQueues: boolean;
  testing: boolean;
  providerFor?(endpoint: Endpoint): Provider;
  now?(): number;
}

export interface LearningService {
  capturePort: LearningCapturePort;
  resolveRollout(useId: string, context: ExecutionContext): Promise<ModelRef | undefined>;
  capabilities: Capability[];
  serve(serverContext: ServerContext): void;
}

const forbidden = (message: string) => new WorkspaceError("forbidden", message);
const invalid = (message: string) => new WorkspaceError("invalid_input", message);
const notFound = (message: string) => new WorkspaceError("not_found", message);

const requireMemberPerson = (context: ExecutionContext) => {
  if (context.actor.kind !== "person" || context.role === "guest") {
    throw forbidden("Learning data self-service controls are available only to active organization members.");
  }
};

const memberAvailability = (context: ExecutionContext) => (
  context.actor.kind !== "person" || context.role === "guest"
    ? { state: "not_enabled" as const, reason: "Learning data self-service controls are available only to active organization members." }
    : { state: "ready" as const }
);

function isRestrictedLabel(tag: LearningSensitivityTag): boolean {
  if (tag.restricted) return true;
  if (tag.name && RESTRICTED_LABEL_RE.test(tag.name)) return true;
  if (RESTRICTED_LABEL_RE.test(tag.labelId)) return true;
  return false;
}

function retentionAppForResource(resourceType?: string): string | undefined {
  if (!resourceType) return undefined;
  if (resourceType === "drive.file" || resourceType === "file" || resourceType.startsWith("drive.")) return "drive";
  if (resourceType.startsWith("chat.")) return "chat";
  if (resourceType.startsWith("mail.")) return "mail";
  if (resourceType.startsWith("calendar.")) return "calendar";
  if (resourceType.startsWith("meet.")) return "meet";
  if (resourceType.startsWith("office.")) return "drive";
  return undefined;
}

function validateS3Bucket(raw: string): string {
  const bucket = raw.trim();
  if (!S3_BUCKET_RE.test(bucket) || bucket.includes("..") || /^\d+\.\d+\.\d+\.\d+$/.test(bucket)) {
    throw invalid("S3 bucket must be 3-63 lowercase letters, digits, dots, or hyphens without '..' or IP literals.");
  }
  return bucket;
}

function validateS3Prefix(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/g, "");
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("..") || trimmed.includes("\\") || /[\u0000-\u001f\u007f]/.test(trimmed) || !S3_PREFIX_RE.test(trimmed)) {
    throw invalid("S3 prefix must not start with '/', contain '..', backslashes, or control characters.");
  }
  return trimmed;
}

function validateS3Region(raw: string): string {
  const region = raw.trim();
  if (!S3_REGION_RE.test(region)) {
    throw invalid("S3 region must contain 1-64 ASCII letters, digits, or hyphens.");
  }
  return region;
}

function validateHfRepoId(raw?: string): string {
  const repoId = raw?.trim() ?? "";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoId)) {
    throw invalid("Hugging Face target requires repoId in owner/dataset format.");
  }
  const [owner, dataset] = repoId.split("/");
  if (owner === "." || owner === ".." || dataset === "." || dataset === "..") {
    throw invalid("Hugging Face repoId segments cannot be '.' or '..'.");
  }
  return repoId;
}

function validateUploadPath(rawPath: string | undefined, baseUrl: URL): URL {
  const path = (rawPath?.trim() || "/files");
  if (/[?#\\@]/.test(path) || /%2e|%2f/i.test(path) || /[\u0000-\u001f\u007f]/.test(path)) {
    throw invalid("Provider uploadPath must be a clean relative path without query, fragment, '@', or encoded traversal.");
  }
  const segments = path.split("/").filter((s) => s.length > 0);
  if (segments.some((s) => s === "." || s === "..")) {
    throw invalid("Provider uploadPath must not contain '.' or '..' traversal segments.");
  }
  const normalizedBase = baseUrl.pathname.replace(/\/+$/g, "");
  const fullPath = `${normalizedBase}/${segments.join("/")}`;
  const resolved = new URL(fullPath, baseUrl.origin);
  if (resolved.origin !== baseUrl.origin) {
    throw invalid("Provider uploadPath resolved outside the connection's origin.");
  }
  return resolved;
}

async function assertSafeUploadUrl(rawUrl: string, testing: boolean): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw invalid("Upload endpoint must be a valid URL.");
  }
  if (url.username || url.password) {
    throw invalid("Upload endpoint URL must not contain embedded credentials.");
  }
  if (url.search || url.hash) {
    throw invalid("Upload endpoint URL must not contain query parameters or fragments.");
  }
  try {
    await checkAddress(url.toString(), { privateNetworks: false, loopback: testing });
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : "Upload endpoint URL is not permitted.");
  }
  return url;
}

/**
 * Executes an external HTTP(S) POST with connect-time DNS rebinding protection (`guardedLookup`),
 * isolated socket (`agent: false`), zero redirect following, bounded 60s timeout, and 64 KB response cap.
 */
async function guardedExternalPost(
  url: URL,
  headers: Record<string, string>,
  body: string,
  testing: boolean,
  timeoutMs = EXTERNAL_UPLOAD_TIMEOUT_MS,
): Promise<{ status: number; body: string }> {
  const rules = { privateNetworks: false, loopback: testing };
  const payload = Buffer.from(body, "utf8");
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      fn();
    };
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "POST",
      lookup: guardedLookup(rules),
      agent: false,
      timeout: timeoutMs,
      headers: {
        ...headers,
        "content-length": String(payload.byteLength),
        "user-agent": "OpenWorkspace-LearningExport/1.0",
      },
    }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        done(() => reject(new WorkspaceError("unavailable", `External upload endpoint attempted an unpermitted redirect (${status}).`)));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_UPLOAD_RESPONSE_BYTES) {
          res.destroy();
          done(() => reject(new WorkspaceError("unavailable", "External upload endpoint response exceeded 64 KB limit.")));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => done(() => resolve({ status, body: Buffer.concat(chunks).toString("utf8") })));
      res.on("error", () => done(() => reject(new WorkspaceError("unavailable", "External upload response stream was interrupted."))));
    });
    const limit = setTimeout(() => {
      req.destroy(new Error(`External upload timed out after ${Math.round(timeoutMs / 1000)} seconds.`));
    }, timeoutMs);
    req.on("timeout", () => req.destroy(new Error(`External upload timed out after ${Math.round(timeoutMs / 1000)} seconds.`)));
    req.on("error", (err: NodeJS.ErrnoException) => {
      done(() => reject(new WorkspaceError("unavailable", err.code === "EREFUSEDADDRESS" ? err.message : `External upload failed: ${err.message}`)));
    });
    req.end(payload);
  });
}

function tokenize(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gi, " ").trim().split(/\s+/).filter(Boolean);
}

/** Deterministic token-level F1 score in [0, 1] for side-by-side evaluation comparisons. */
function tokenF1Score(predicted: string, expected: string): number {
  const pred = tokenize(predicted);
  const gold = tokenize(expected);
  if (!gold.length && !pred.length) return 1;
  if (!gold.length || !pred.length) return 0;
  if (predicted.trim().toLowerCase() === expected.trim().toLowerCase()) return 1;
  const goldCounts = new Map<string, number>();
  for (const token of gold) goldCounts.set(token, (goldCounts.get(token) ?? 0) + 1);
  let overlap = 0;
  for (const token of pred) {
    const remaining = goldCounts.get(token) ?? 0;
    if (remaining > 0) {
      overlap++;
      goldCounts.set(token, remaining - 1);
    }
  }
  if (overlap === 0) return 0;
  const precision = overlap / pred.length;
  const recall = overlap / gold.length;
  return Math.round(((2 * precision * recall) / (precision + recall)) * 1000) / 1000;
}

function buildSampleFromCapture(capture: LearningCapture, targetKind: LearningDatasetKind): LearningSamplePayload | undefined {
  // Part Y.3 / Y.9 strict unknown isolation: unknown outcomes NEVER enter BP54 training datasets or L.5 eval sets.
  if (
    capture.objectTypes.includes("graded_outcome:unknown")
    || capture.objectTypes.includes("outcome:unknown")
  ) {
    return undefined;
  }
  const isBusinessConfirmed = capture.objectTypes.includes("label:completed_in_business_terms");
  const businessLabelMeta = isBusinessConfirmed
    ? { labelKind: "completed_in_business_terms", labelWeight: "business_confirmed_highest", numericWeight: 100 }
    : {};
  const capSummary = capture.capabilityIds.length ? capture.capabilityIds.join(" -> ") : `${capture.app}.action`;
  const objSummary = capture.objectTypes.length ? capture.objectTypes.join(", ") : "Resource";
  const hasContent = capture.captureMode === "content" && capture.content !== undefined;
  const content = capture.content;

  if (targetKind === "preference_pairs") {
    if (capture.outcome === "edited" && hasContent && content?.draft !== undefined && content?.edited !== undefined) {
      const promptText = content.prompt?.trim() || `Draft content for ${objSummary} in ${capture.app}.`;
      return {
        format: "trl_dpo",
        prompt: [{ role: "user", content: promptText }],
        chosen: [{ role: "assistant", content: content.edited }],
        rejected: [{ role: "assistant", content: content.draft }],
        metadata: { captureId: capture.id, outcome: capture.outcome, app: capture.app, objectTypes: capture.objectTypes },
      };
    }
    if (capture.outcome === "approved" && content?.approvedCapability && content?.rejectedCapability) {
      const promptText = hasContent && content.prompt ? content.prompt : `Select the approved action for ${objSummary} in ${capture.app}.`;
      return {
        format: "trl_dpo",
        prompt: [{ role: "user", content: promptText }],
        chosen: [{ role: "assistant", content: `Execute approved capability: ${content.approvedCapability}` }],
        rejected: [{ role: "assistant", content: `Execute rejected capability: ${content.rejectedCapability}` }],
        metadata: { captureId: capture.id, outcome: capture.outcome, app: capture.app, objectTypes: capture.objectTypes },
      };
    }
    return undefined;
  }

  if (targetKind === "trajectories") {
    if (capture.kind !== "trajectory" && capture.capabilityIds.length === 0) return undefined;
    const userPrompt = hasContent && content?.prompt
      ? content.prompt
      : `Handle ${capture.app} workflow on ${objSummary} (${capture.outcome}).`;
    const toolCalls = (hasContent && content?.toolCalls?.length)
      ? content.toolCalls.map((call, idx) => ({
          id: call.id || `call_${idx + 1}`,
          type: "function" as const,
          function: {
            name: call.capability,
            arguments: JSON.stringify(call.arguments ?? { objectType: call.objectType ?? capture.objectTypes[0] ?? "Resource" }),
          },
        }))
      : capture.capabilityIds.map((cap, idx) => ({
          id: `call_${idx + 1}`,
          type: "function" as const,
          function: {
            name: cap,
            arguments: JSON.stringify({ objectType: capture.objectTypes[idx] ?? capture.objectTypes[0] ?? "Resource" }),
          },
        }));
    const messages: TrlMessage[] = [
      { role: "system", content: `Open Workspace ${capture.app} assistant operating on typed ontology objects.` },
      { role: "user", content: userPrompt },
      {
        role: "assistant",
        content: toolCalls.length ? "" : (hasContent && content?.answer ? content.answer : `Completed ${capSummary} on ${objSummary}.`),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
    ];
    for (const tc of toolCalls) {
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        name: tc.function.name,
        content: JSON.stringify({ outcome: capture.outcome, objectTypes: capture.objectTypes }),
      });
    }
    if (toolCalls.length) {
      messages.push({
        role: "assistant",
        content: hasContent && content?.answer
          ? content.answer
          : `Completed ${capSummary} on ${objSummary} (${capture.outcome}).`,
      });
    }
    return {
      format: "trl_sft",
      messages,
      expected: messages.at(-1)?.content ?? capSummary,
      metadata: { captureId: capture.id, captureMode: capture.captureMode, capabilityIds: capture.capabilityIds, objectTypes: capture.objectTypes, outcome: capture.outcome, ...businessLabelMeta },
    };
  }

  if (targetKind === "cited_qa") {
    if (capture.kind !== "cited_qa" || !hasContent || !content?.question || !content?.answer) return undefined;
    const citationsText = (content.citations ?? []).map((c, idx) => `[${idx + 1}] ${c.resourceType}:${c.resourceId}${c.quote ? ` — ${c.quote}` : ""}`).join("\n");
    return {
      format: "trl_sft",
      messages: [
        { role: "system", content: "Answer strictly from cited organization knowledge passages." },
        { role: "user", content: content.question },
        { role: "assistant", content: citationsText ? `${content.answer}\n\nCitations:\n${citationsText}` : content.answer },
      ],
      expected: content.answer,
      metadata: { captureId: capture.id, departmentId: capture.departmentId, citations: content.citations ?? [] },
    };
  }

  if (targetKind === "org_style") {
    if (capture.kind !== "org_style" || !hasContent || !content?.documentText) return undefined;
    const title = content.templateTitle?.trim() || `Organization ${capture.app} template`;
    return {
      format: "trl_sft",
      messages: [
        { role: "system", content: "Write in the organization's established style and structure." },
        { role: "user", content: `Draft in organization style: ${title}` },
        { role: "assistant", content: content.documentText },
      ],
      expected: content.documentText,
      metadata: { captureId: capture.id, templateTitle: title },
    };
  }

  if (targetKind === "eval_set") {
    // Part L.5 evaluation-set hygiene: require human-curated (admin cited_qa / org_style),
    // human-edited (`outcome === "edited"` with curated `edited` text), or explicitly human-approved items.
    // Never auto-draw uncurated raw model outputs (`accepted`/`rejected`/`retried`/`declined`/`undone`).
    if (capture.outcome === "edited" && hasContent && content?.edited) {
      const promptText = content.prompt?.trim() || `Improve draft for ${objSummary} in ${capture.app}.`;
      return {
        format: "trl_sft",
        messages: [
          { role: "user", content: promptText },
          { role: "assistant", content: content.edited },
        ],
        expected: content.edited,
        metadata: { captureId: capture.id, sourceKind: capture.kind, curatedBy: "human_edit" },
      };
    }
    if (capture.kind === "cited_qa" && hasContent && content?.question && content?.answer) {
      return {
        format: "trl_sft",
        messages: [
          { role: "user", content: content.question },
          { role: "assistant", content: content.answer },
        ],
        expected: content.answer,
        metadata: { captureId: capture.id, sourceKind: capture.kind, curatedBy: "admin_curated_qa" },
      };
    }
    if (capture.kind === "org_style" && hasContent && content?.documentText) {
      const title = content.templateTitle?.trim() || `Organization ${capture.app} template`;
      return {
        format: "trl_sft",
        messages: [
          { role: "user", content: `Draft in organization style: ${title}` },
          { role: "assistant", content: content.documentText },
        ],
        expected: content.documentText,
        metadata: { captureId: capture.id, sourceKind: capture.kind, curatedBy: "admin_curated_style" },
      };
    }
    // Part Y.9: System-of-record confirmed business completions (`completed_in_business_terms`) carry highest weight (100) for L.5 eval sets.
    if (isBusinessConfirmed) {
      const promptText = `Verified business-outcome workflow for ${capture.app} on ${objSummary}.`;
      const expected = `Completed ${capSummary} (confirmed in business terms by system of record).`;
      return {
        format: "trl_sft",
        messages: [
          { role: "user", content: promptText },
          { role: "assistant", content: expected },
        ],
        expected,
        metadata: {
          captureId: capture.id,
          sourceKind: capture.kind,
          curatedBy: "system_of_record_business_outcome",
          ...businessLabelMeta,
        },
      };
    }
    const explicitlyHumanApproved = capture.outcome === "approved" && (
      capture.approvals.some((a) => a.decision === "approved")
      || Boolean(content?.approvedCapability)
    );
    if (explicitlyHumanApproved) {
      if (hasContent && content?.answer) {
        const promptText = content.prompt ?? content.question ?? `Answer request in ${capture.app}.`;
        return {
          format: "trl_sft",
          messages: [
            { role: "user", content: promptText },
            { role: "assistant", content: content.answer },
          ],
          expected: content.answer,
          metadata: { captureId: capture.id, sourceKind: capture.kind, curatedBy: "human_approval" },
        };
      }
      const promptText = `Select approved capabilities for ${capture.app} on ${objSummary}.`;
      const expected = content?.approvedCapability
        ? `Execute approved capability: ${content.approvedCapability}`
        : `Capabilities: ${capSummary} (approved)`;
      return {
        format: "trl_sft",
        messages: [
          { role: "user", content: promptText },
          { role: "assistant", content: expected },
        ],
        expected,
        metadata: { captureId: capture.id, sourceKind: capture.kind, capabilityIds: capture.capabilityIds, curatedBy: "human_approval" },
      };
    }
    return undefined;
  }

  return undefined;
}

export function createLearningService(options: LearningServiceOptions): LearningService {
  const { repository, modelsRepository, secrets, tasks, audit, events, notifications, featureSuites, adminPrivileges, minimumGroupSize, memberships, retention, ontology, governance, blobs, s3Uploader, declaredUses, roleModelForUse, evaluateModel, runsQueues, testing } = options;
  const now = options.now ?? Date.now;
  const providerFor = options.providerFor ?? sdkProvider;

  const hasLearningAdmin = async (context: ExecutionContext): Promise<boolean> => {
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    if (context.role === "guest") return false;
    if (isUnrestrictedOrgAdmin(context)) return true;
    if (!adminPrivileges) return false;
    if (await adminPrivileges.isUnrestrictedAdmin(context)) return true;
    const scope = await adminPrivileges.scopeForPrivileges(context, ["models.learning.manage"]);
    return scope?.mode === "organization";
  };

  const requireLearningAdmin = async (context: ExecutionContext) => {
    if (!(await hasLearningAdmin(context))) {
      throw forbidden("Only the organization's administrators or delegated models.learning.manage holders manage learning data.");
    }
  };

  const assertNoErasedContributors = async (workspace: string, releaseId: string) => {
    const [contributors, erasedIds] = await Promise.all([
      repository.listContributors(workspace, releaseId),
      repository.erasedUserIds(workspace),
    ]);
    const erasedSet = new Set(erasedIds);
    if (contributors.some((c) => erasedSet.has(c.userId))) {
      throw new WorkspaceError("conflict", "This release contains samples from a contributor who requested erasure. Build a new release before exporting or evaluating.");
    }
  };

  const recordAudit = async (
    context: ExecutionContext,
    capability: string,
    outcome: "done" | "internal" | "forbidden",
    detail: Record<string, unknown>,
    enforceRecordedFirst = false,
  ) => {
    const rawId = detail.exportId ?? detail.releaseId ?? detail.datasetId ?? detail.erasureId ?? detail.evaluationId ?? detail.rolloutId ?? detail.userId ?? detail.scopeId;
    const resourceId = (typeof rawId === "string" && rawId.trim().length > 0)
      ? rawId.trim()
      : (detail.scopeType === "organization" ? "organization" : "learning");
    const learningConsent = detail.scopeType !== undefined && detail.contentCapture !== undefined
      ? {
          scopeType: String(detail.scopeType),
          scopeId: typeof detail.scopeId === "string" && detail.scopeId.trim() ? detail.scopeId.trim() : "organization",
          app: typeof detail.app === "string" && detail.app.trim() ? detail.app.trim() : "*",
          structureCapture: Boolean(detail.structureCapture),
          contentCapture: Boolean(detail.contentCapture),
          regionalDutiesConfirmed: Boolean(detail.regionalDutiesConfirmed),
          euWorksCouncilConfirmed: Boolean(detail.euWorksCouncilConfirmed),
          jpAppiNoticeConfirmed: Boolean(detail.jpAppiNoticeConfirmed),
        }
      : undefined;
    const writing = audit.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: now(),
      actor: context.actor,
      channel: context.channel,
      capability,
      outcome,
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: {
        service: "models",
        resource: { workspace: context.workspace, type: "models.learning", id: resourceId },
        ...(typeof detail.error === "string" ? { ending: detail.error.slice(0, 200) } : {}),
        ...(learningConsent ? { learningConsent } : {}),
      },
    });
    if (enforceRecordedFirst || recordedFirst(context)) {
      try {
        await writing;
      } catch {
        throw new Unrecorded(false);
      }
    } else {
      await writing.catch(() => undefined);
    }
  };

  const announce = async (context: ExecutionContext, type: string, data: Record<string, unknown>, subject?: string) => {
    await events?.publish(context, type, data, subject ? { subject } : undefined).catch(() => undefined);
  };

  /**
   * Resolves effective structure/content capture policy for `(workspace, userId, app)` across
   * organization and department chain layers. Defaults: structureCapture = true, contentCapture = false.
   */
  async function resolveEffectivePolicy(workspace: string, userId: string, app: string) {
    const policies = await repository.listPolicies(workspace);
    const chain = (await memberships?.departmentChain?.(workspace, { user: userId }).catch(() => [])) ?? [];
    const primaryDepartmentId = chain.length ? chain[chain.length - 1] : undefined;

    let structureCapture = true;
    let contentCapture = false;
    let employeeNotice = DEFAULT_LEARNING_EMPLOYEE_NOTICE;

    const apply = (scopeType: LearningPolicyScope, scopeId: string, appKey: string) => {
      const match = policies.find((p) => p.scopeType === scopeType && p.scopeId === scopeId && p.app === appKey);
      if (!match) return;
      structureCapture = match.structureCapture;
      contentCapture = match.contentCapture;
      if (match.employeeNotice?.trim()) employeeNotice = match.employeeNotice.trim();
    };

    // Layer order: org '*' -> org <app> -> dept chain (root..leaf) '*' then <app>
    apply("organization", "", "*");
    if (app !== "*") apply("organization", "", app);
    for (const deptId of chain) {
      apply("department", deptId, "*");
      if (app !== "*") apply("department", deptId, app);
    }

    return { structureCapture, contentCapture, employeeNotice, departmentChain: chain, primaryDepartmentId, policies };
  }

  async function recordCaptureInternal(
    context: ExecutionContext,
    kind: LearningCapture["kind"],
    input: {
      app: string;
      outcome: LearningOutcome;
      modelId?: string;
      provider?: string;
      capabilityIds?: string[];
      objectTypes?: string[];
      approvals?: LearningCapture["approvals"];
      timings?: Partial<LearningCapture["timings"]>;
      audience?: LearningCapture["audience"];
      sourceResourceType?: string;
      sourceResourceId?: string;
      sensitivityLabels?: LearningSensitivityTag[];
      content?: LearningCaptureContent;
    },
  ): Promise<RecordCaptureResult> {
    const workspace = context.workspace;
    const userId = context.actor.id;
    if (context.actor.kind !== "person" || context.role === "guest") {
      return { captured: false, reason: "disabled" };
    }
    if (!(await hasConfiguredModel(modelsRepository, workspace))) {
      return { captured: false, reason: "disabled" };
    }
    // Part Y.3 / Y.9 strict unknown isolation: refuse capturing unknown outcomes into learning data.
    if (
      (input.objectTypes ?? []).includes("graded_outcome:unknown")
      || (input.objectTypes ?? []).includes("outcome:unknown")
    ) {
      return { captured: false, reason: "disabled" };
    }
    const app = input.app.trim();
    if (!app) throw invalid("Capture app identifier is required.");

    if (await repository.isUserErased(workspace, userId)) {
      return { captured: false, reason: "erased" };
    }

    const optOut = await repository.getOptOut(workspace, userId);
    if (optOut?.structureOptOut) {
      return { captured: false, reason: "opted_out" };
    }

    const effective = await resolveEffectivePolicy(workspace, userId, app);
    if (!effective.structureCapture && !effective.contentCapture) {
      return { captured: false, reason: "disabled" };
    }

    // Verify actual org-wide sharing for Drive files before permitting audience === "org_wide" (prevent audience spoofing).
    let audience: LearningCapture["audience"] = input.audience ?? "private";
    const sourceResourceType = input.sourceResourceType?.trim() || undefined;
    const sourceResourceId = input.sourceResourceId?.trim() || undefined;
    if (audience === "org_wide" && sourceResourceId && (sourceResourceType === "drive.file" || sourceResourceType === "file") && governance?.isFileOrgWide) {
      const verifiedOrgWide = await governance.isFileOrgWide(workspace, sourceResourceId);
      if (!verifiedOrgWide) audience = "private";
    }

    // Content is captured ONLY when policy turns content capture ON for this department/app, user has NOT opted out,
    // AND audience is genuinely org_wide (never persist raw private/group content!).
    const allowContent = effective.contentCapture && !(optOut?.contentOptOut) && audience === "org_wide" && input.content !== undefined;
    if (!allowContent && !effective.structureCapture) {
      return { captured: false, reason: optOut?.contentOptOut ? "opted_out" : "disabled" };
    }
    const captureMode: LearningCaptureMode = allowContent ? "content" : "structure_only";

    const timestamp = now();
    const startedAt = typeof input.timings?.startedAt === "number" && Number.isFinite(input.timings.startedAt) ? Math.max(0, Math.round(input.timings.startedAt)) : timestamp;
    const endedAt = typeof input.timings?.endedAt === "number" && Number.isFinite(input.timings.endedAt) ? Math.max(0, Math.round(input.timings.endedAt)) : timestamp;
    const durationMs = typeof input.timings?.durationMs === "number" && Number.isFinite(input.timings.durationMs) ? Math.max(0, Math.round(input.timings.durationMs)) : Math.max(0, endedAt - startedAt);
    const stepTimingsMs: number[] | undefined = Array.isArray(input.timings?.stepTimingsMs)
      ? input.timings.stepTimingsMs
        .slice(0, 50)
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0)
        .map((v) => Math.round(v))
      : undefined;

    // Whitelist approvals & sensitivity labels (prevent smuggling free text through structure_only captures).
    const approvals: LearningApprovalStep[] = (input.approvals ?? []).slice(0, 50).map((a) => ({
      capability: String(a.capability).trim().slice(0, 120),
      decision: a.decision === "declined" ? "declined" : a.decision === "auto" ? "auto" : "approved",
      at: typeof a.at === "number" && Number.isFinite(a.at) ? Math.round(a.at) : timestamp,
    }));

    const labels: LearningSensitivityTag[] = (input.sensitivityLabels ?? []).slice(0, 30).map((tag) => ({
      labelId: String(tag.labelId).trim().slice(0, 120),
      ...(tag.name ? { name: String(tag.name).trim().slice(0, 120) } : {}),
      restricted: Boolean(tag.restricted),
    }));
    if (sourceResourceId && (sourceResourceType === "drive.file" || sourceResourceType === "file") && governance) {
      const fileLabels = await governance.fileSensitivityLabels(workspace, sourceResourceId);
      for (const fl of fileLabels) {
        if (!labels.some((existing) => existing.labelId === fl.labelId)) labels.push(fl);
      }
    }

    // Construct strictly whitelisted content object when content capture is allowed.
    const sanitizedContent: LearningCaptureContent | undefined = allowContent && input.content ? {
      ...(typeof input.content.prompt === "string" ? { prompt: input.content.prompt.slice(0, 20_000) } : {}),
      ...(typeof input.content.draft === "string" ? { draft: input.content.draft.slice(0, 20_000) } : {}),
      ...(typeof input.content.edited === "string" ? { edited: input.content.edited.slice(0, 20_000) } : {}),
      ...(typeof input.content.approvedCapability === "string" ? { approvedCapability: input.content.approvedCapability.slice(0, 120) } : {}),
      ...(typeof input.content.rejectedCapability === "string" ? { rejectedCapability: input.content.rejectedCapability.slice(0, 120) } : {}),
      ...(typeof input.content.question === "string" ? { question: input.content.question.slice(0, 4_000) } : {}),
      ...(typeof input.content.answer === "string" ? { answer: input.content.answer.slice(0, 20_000) } : {}),
      ...(Array.isArray(input.content.citations)
        ? {
            citations: input.content.citations.slice(0, 30).map((c) => ({
              resourceType: String(c.resourceType).trim().slice(0, 80),
              resourceId: String(c.resourceId).trim().slice(0, 128),
              ...(typeof c.quote === "string" ? { quote: c.quote.slice(0, 2_000) } : {}),
            })),
          }
        : {}),
      ...(Array.isArray(input.content.toolCalls)
        ? {
            toolCalls: input.content.toolCalls.slice(0, 20).map((tc) => ({
              id: String(tc.id).trim().slice(0, 120),
              capability: String(tc.capability).trim().slice(0, 120),
              ...(typeof tc.objectType === "string" ? { objectType: tc.objectType.trim().slice(0, 120) } : {}),
              ...(tc.arguments && typeof tc.arguments === "object" && !Array.isArray(tc.arguments)
                ? {
                    arguments: Object.fromEntries(
                      Object.entries(tc.arguments)
                        .slice(0, 20)
                        .filter(([k]) => k.length <= 120)
                        .map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 2_000) : v]),
                    ),
                  }
                : {}),
              ...(typeof tc.resultSummary === "string" ? { resultSummary: tc.resultSummary.slice(0, 2_000) } : {}),
            })),
          }
        : {}),
      ...(typeof input.content.templateTitle === "string" ? { templateTitle: input.content.templateTitle.slice(0, 240) } : {}),
      ...(typeof input.content.documentText === "string" ? { documentText: input.content.documentText.slice(0, 20_000) } : {}),
      ...(typeof input.content.systemPrompt === "string" ? { systemPrompt: input.content.systemPrompt.slice(0, 4_000) } : {}),
    } : undefined;

    const normalizedProvider = input.provider?.trim().toLowerCase() || undefined;

    const capture: LearningCapture = {
      id: randomUUID(),
      workspace,
      kind,
      app,
      ...(effective.primaryDepartmentId ? { departmentId: effective.primaryDepartmentId } : {}),
      userId,
      captureMode,
      outcome: input.outcome,
      ...(input.modelId?.trim() ? { modelId: input.modelId.trim().slice(0, 160) } : {}),
      ...(normalizedProvider ? { provider: normalizedProvider.slice(0, 120) } : {}),
      capabilityIds: [...new Set((input.capabilityIds ?? []).slice(0, 50).map((c) => c.trim().slice(0, 120)).filter(Boolean))],
      objectTypes: [...new Set((input.objectTypes ?? []).slice(0, 50).map((o) => o.trim().slice(0, 120)).filter(Boolean))],
      approvals,
      timings: { startedAt, endedAt, durationMs, ...(stepTimingsMs && stepTimingsMs.length ? { stepTimingsMs } : {}) },
      audience,
      ...(sourceResourceType ? { sourceResourceType } : {}),
      ...(sourceResourceId ? { sourceResourceId } : {}),
      sensitivityLabels: labels,
      deletedSinceCapture: false,
      // Strict invariant: NEVER store content unless captureMode === "content" && audience === "org_wide".
      ...(sanitizedContent ? { content: sanitizedContent } : {}),
      createdAt: timestamp,
    };

    await repository.addCapture(capture);
    return { captured: true, id: capture.id, captureMode };
  }

  const capturePort: LearningCapturePort = {
    recordAiOutcome: (context, input: RecordAiOutcomeInput) => recordCaptureInternal(context, "ai_outcome", input),
    recordTrajectory: (context, input: RecordTrajectoryInput) => recordCaptureInternal(context, "trajectory", input),
    markSourceDeleted: (workspace, resourceType, resourceId) => repository.markSourceDeleted(workspace, resourceType, resourceId),
    deleteCapture: (workspace, captureId) => repository.atomically(async (store) => {
      const samplesRemoved = await store.deleteSamplesByCapture?.(workspace, captureId) ?? 0;
      const captureDeleted = await store.deleteCapture?.(workspace, captureId) ?? false;
      return { captureDeleted, samplesRemoved };
    }),
    canStoreContent: async (workspace, userId, app) => {
      const [effective, optOut, erased] = await Promise.all([
        resolveEffectivePolicy(workspace, userId, app),
        repository.getOptOut(workspace, userId),
        repository.isUserErased(workspace, userId),
      ]);
      if (erased || optOut?.structureOptOut || optOut?.contentOptOut) return false;
      return effective.contentCapture;
    },
    hasSignalForSource: async (workspace, userId, sourceResourceId) =>
      await repository.hasCaptureForSource?.(workspace, userId, sourceResourceId) ?? false,
    redactText: async (workspace, text) => {
      const ontoPort = ontology?.();
      const [profiles, onto] = await Promise.all([
        memberships?.memberProfiles ? memberships.memberProfiles(workspace).catch(() => undefined) : Promise.resolve(undefined),
        ontoPort ? ontoPort.activeVersion(workspace).catch(() => ({ version: 0, types: [] as string[] })) : Promise.resolve({ version: 0, types: [] as string[] }),
      ]);
      const knownPeople: { name?: string; email?: string }[] = [];
      if (profiles) {
        for (const p of profiles.values()) {
          if (p.name || p.email) knownPeople.push({ ...(p.name ? { name: p.name } : {}), ...(p.email ? { email: p.email } : {}) });
        }
      }
      const deidCtx: DeidentificationContext = {
        rules: DEFAULT_DEIDENTIFICATION_RULES,
        knownPeople,
        ontologyTypes: onto.types,
      };
      return deidentifyText(text, deidCtx).value;
    },
  };

  async function buildEmployeeNotice(context: ExecutionContext): Promise<LearningEmployeeNotice> {
    const workspace = context.workspace;
    const userId = context.actor.id;
    const effective = await resolveEffectivePolicy(workspace, userId, "*");
    const optOut = await repository.getOptOut(workspace, userId);
    const erased = await repository.isUserErased(workspace, userId);

    // Find every app where content capture is effectively enabled for this employee's org/department chain.
    const candidateApps = new Set<string>(["*"]);
    for (const p of effective.policies) candidateApps.add(p.app);
    const contentEnabledApps: string[] = [];
    for (const app of candidateApps) {
      if (app === "*") continue;
      const appEff = await resolveEffectivePolicy(workspace, userId, app);
      if (appEff.contentCapture) contentEnabledApps.push(app);
    }
    if (effective.contentCapture && !contentEnabledApps.includes("*")) contentEnabledApps.unshift("*");

    let departmentName: string | undefined;
    if (effective.primaryDepartmentId && memberships?.listDepartments) {
      const depts = await memberships.listDepartments(workspace).catch(() => []);
      departmentName = depts.find((d) => d.id === effective.primaryDepartmentId)?.displayPath;
    }

    return {
      notice: effective.employeeNotice,
      ...(effective.primaryDepartmentId ? { departmentId: effective.primaryDepartmentId } : {}),
      ...(departmentName ? { departmentName } : {}),
      structureCaptureEnabled: effective.structureCapture && !erased && !(optOut?.structureOptOut),
      contentCaptureEnabled: (effective.contentCapture || contentEnabledApps.length > 0) && !erased && !(optOut?.contentOptOut),
      contentEnabledApps: contentEnabledApps.sort(),
      optOut: {
        structureOptOut: erased || Boolean(optOut?.structureOptOut),
        contentOptOut: erased || Boolean(optOut?.contentOptOut),
        ...(optOut?.reason ? { reason: optOut.reason } : {}),
        ...(optOut?.updatedAt ? { updatedAt: optOut.updatedAt } : {}),
      },
      erased,
    };
  }

  /** Executes a queued (or inline) export job and writes its package artifacts to the requested target. */
  async function runExportJob(exportId: string, context: ExecutionContext): Promise<LearningExportJob> {
    const workspace = context.workspace;
    const job = await repository.getExport(workspace, exportId);
    if (!job) throw notFound(`There is no learning export job ${exportId}.`);
    const release = await repository.getRelease(workspace, job.releaseId);
    if (!release) throw notFound(`There is no dataset release ${job.releaseId}.`);

    const running: LearningExportJob = { ...job, status: "running", error: undefined };
    await repository.putExport(running);

    try {
      if (release.status !== "approved" && release.status !== "exported") {
        throw new WorkspaceError("conflict", "A human reviewer must approve this release before exporting.");
      }
      await assertNoErasedContributors(workspace, release.id);

      const approvedSamples = await repository.listSamples(workspace, release.id, { reviewStatus: "approved", limit: 10_000 });
      if (approvedSamples.length === 0) {
        throw new WorkspaceError("conflict", "A human reviewer must approve at least one sample before exporting this release.");
      }

      const completedAt = now();
      const pkg = buildLearningExportPackage(release, approvedSamples, job.format, completedAt);
      const zipBytes = createZipArchive(pkg.files.map((f) => ({ path: f.path, data: f.bytes, mtime: new Date(completedAt) })));
      const archiveSha256 = createHash("sha256").update(zipBytes).digest("hex");
      const archiveKey = `learning-${workspace}-${job.id}-${archiveSha256.slice(0, 12)}.zip`;

      let deliveryLocation = learningExportRoutes.download(job.id);

      // Always store the self-contained ZIP archive in BLOB_STORAGE when available for download/audit provenance.
      if (blobs) {
        const area = blobs.area(EXPORT_AREA);
        const pending = await area.begin(archiveKey);
        try {
          await pending.write([zipBytes], { final: true });
          await pending.commit({ size: zipBytes.byteLength, sha256: archiveSha256 });
        } catch (err) {
          await pending.abort().catch(() => undefined);
          throw err;
        }
      }

      if (job.target === "s3") {
        const hasCustomExternalS3 = Boolean(job.targetConfig.bucket || job.targetConfig.endpoint);
        if (hasCustomExternalS3) {
          if (!s3Uploader) {
            throw new WorkspaceError("not_configured", "External S3 export uploader is not configured.");
          }
          if (!job.targetConfig.bucket) throw invalid("External S3 export requires a valid bucket name.");
          const bucket = validateS3Bucket(job.targetConfig.bucket);
          const prefix = validateS3Prefix(job.targetConfig.prefix?.trim() || `${EXPORT_S3_AREA}/${workspace}/${release.id}/${job.id}`);
          const region = job.targetConfig.region?.trim() ? validateS3Region(job.targetConfig.region) : undefined;
          if (job.targetConfig.endpoint) {
            await assertSafeUploadUrl(job.targetConfig.endpoint, testing);
          }
          const accessKey = job.targetConfig.tokenSecretRef ? await secrets.read(job.targetConfig.tokenSecretRef) : undefined;
          let accessKeyId: string | undefined;
          let secretAccessKey: string | undefined;
          if (accessKey && accessKey.includes(":")) {
            const sep = accessKey.indexOf(":");
            accessKeyId = accessKey.slice(0, sep);
            secretAccessKey = accessKey.slice(sep + 1);
          }
          if (!accessKeyId || !secretAccessKey) {
            throw invalid("External S3 bucket or endpoint requires sealed credentials (token formatted as accessKeyId:secretAccessKey).");
          }
          const uploaded = await s3Uploader.upload({
            bucket,
            ...(job.targetConfig.endpoint ? { endpoint: job.targetConfig.endpoint } : {}),
            ...(region ? { region } : {}),
            prefix,
            accessKeyId,
            secretAccessKey,
            useDeploymentCredentials: false,
            testing,
            files: [
              ...pkg.files.map((f) => ({ path: f.path, bytes: f.bytes, contentType: f.contentType })),
              { path: "package.zip", bytes: zipBytes, contentType: "application/zip" },
            ],
          });
          deliveryLocation = uploaded.location;
        } else if (blobs) {
          // Deployment-managed storage: use server-derived keys only and never leak host paths (`blobs.where`).
          const s3Area = blobs.area(EXPORT_S3_AREA);
          for (const f of pkg.files) {
            const key = `${workspace}_${job.id}_${f.path.replaceAll("/", "_")}`;
            const p = await s3Area.begin(key);
            await p.write([f.bytes], { final: true });
            await p.commit({ size: f.bytes.byteLength, sha256: f.sha256 });
          }
          deliveryLocation = `storage://${EXPORT_S3_AREA}/${workspace}/${job.id}`;
        } else {
          throw new WorkspaceError("not_configured", "Object storage is not configured for S3 dataset export.");
        }
      } else if (job.target === "huggingface") {
        const repoId = validateHfRepoId(job.targetConfig.repoId);
        const hubBase = await assertSafeUploadUrl((job.targetConfig.hubUrl?.trim() || "https://huggingface.co").replace(/\/+$/, ""), testing);
        const commitUrl = await assertSafeUploadUrl(`${hubBase.origin}${hubBase.pathname.replace(/\/+$/, "")}/api/datasets/${repoId}/commit/main`, testing);
        const token = job.targetConfig.tokenSecretRef ? await secrets.read(job.targetConfig.tokenSecretRef) : undefined;

        const ndjsonLines = [
          JSON.stringify({ key: "header", value: { summary: `Open Workspace release v${release.releaseNumber} (${release.id})` } }),
          ...pkg.files.map((file) => JSON.stringify({
            key: "file",
            value: {
              path: file.path,
              encoding: "base64",
              content: Buffer.from(file.bytes).toString("base64"),
            },
          })),
        ].join("\n");

        const response = await guardedExternalPost(commitUrl, {
          "content-type": "application/x-ndjson",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        }, ndjsonLines, testing);
        if (response.status < 200 || response.status >= 300) {
          throw new WorkspaceError("unavailable", `Hugging Face Hub rejected the upload (${response.status}).`);
        }
        deliveryLocation = `${hubBase.origin}${hubBase.pathname.replace(/\/+$/, "")}/datasets/${repoId}`;
      } else if (job.target === "provider_api") {
        const connectionId = job.targetConfig.connectionId?.trim();
        if (!connectionId) throw invalid("Provider API export requires connectionId.");
        const connection = await modelsRepository.connection(connectionId);
        if (!connection || !connection.enabled) throw notFound(`Model connection ${connectionId} is unavailable.`);
        const preset = presetOf(connection.preset);
        // This uploader pins approved DNS results and cannot delegate resolution to a proxy.
        if (connection.limits.route && connection.limits.route !== "direct") {
          throw invalid("Provider dataset export requires a direct connection.");
        }
        const baseRaw = (connection.address ?? preset?.address ?? "").replace(/\/+$/, "");
        if (!baseRaw) throw invalid(`Model connection ${connection.name} has no endpoint address.`);
        const baseUrl = await assertSafeUploadUrl(baseRaw, testing);
        const uploadUrl = validateUploadPath(job.targetConfig.uploadPath, baseUrl);
        await assertSafeUploadUrl(uploadUrl.toString(), testing);
        const apiKey = connection.keyRef ? await secrets.read(connection.keyRef) : undefined;

        const primaryJsonl = pkg.files.find((f) => f.path.endsWith(".jsonl")) ?? pkg.files[0];
        const response = await guardedExternalPost(uploadUrl, {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        }, JSON.stringify({
          purpose: "fine-tune",
          filename: primaryJsonl.path,
          format: job.format,
          sha256: primaryJsonl.sha256,
          contentBase64: Buffer.from(primaryJsonl.bytes).toString("base64"),
          croissant: pkg.croissant,
        }), testing);
        if (response.status < 200 || response.status >= 300) {
          throw new WorkspaceError("unavailable", `Provider upload endpoint rejected the dataset (${response.status}).`);
        }
        let remoteId = uploadUrl.toString();
        try {
          const parsed = JSON.parse(response.body) as { id?: string; url?: string };
          if (typeof parsed.url === "string" && URL.parse(parsed.url)?.origin === baseUrl.origin) remoteId = parsed.url;
          else if (typeof parsed.id === "string" && ID_SAFE.test(parsed.id)) remoteId = `${uploadUrl.toString()}/${parsed.id}`;
        } catch { /* keep URL */ }
        deliveryLocation = remoteId;
      }

      const finished: LearningExportJob = {
        ...running,
        status: "completed",
        archiveKey,
        archiveSize: zipBytes.byteLength,
        archiveSha256,
        checksums: pkg.checksums,
        deliveryLocation,
        ...(job.target === "download" ? { downloadUrl: learningExportRoutes.download(job.id) } : {}),
        completedAt,
      };
      await repository.atomically(async (store) => {
        await store.putExport(finished);
        const latestRelease = await store.getRelease(workspace, release.id);
        if (latestRelease && latestRelease.status === "approved") {
          await store.putRelease({ ...latestRelease, status: "exported", exportedAt: completedAt });
        }
      });

      await recordAudit(context, "models.learning.export.complete", "done", {
        exportId: job.id, releaseId: release.id, target: job.target, format: job.format, archiveSha256, deliveryLocation,
      });
      await announce(context, "models.learning.export.completed", {
        exportId: job.id, releaseId: release.id, target: job.target, format: job.format, status: "completed", archiveSha256,
      }, job.id);
      return finished;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed: LearningExportJob = { ...running, status: "failed", error: message, completedAt: now() };
      await repository.putExport(failed);
      await recordAudit(context, "models.learning.export.complete", "internal", {
        exportId: job.id, releaseId: release.id, target: job.target, error: message,
      });
      await announce(context, "models.learning.export.completed", {
        exportId: job.id, releaseId: release.id, target: job.target, format: job.format, status: "failed",
      }, job.id);
      throw error;
    }
  }

  // Register background export queue & task handler.
  tasks.defineQueue({
    name: EXPORT_QUEUE,
    concurrency: 2,
    timeoutMs: 5 * 60_000,
    maxWaiting: 500,
    maxWaitingPerOrganization: 50,
    organizationShare: 1,
  });
  tasks.define({
    kind: EXPORT_TASK,
    queue: EXPORT_QUEUE,
    maxAttempts: 1,
    description: "Builds and delivers an approved learning dataset package (TRL JSONL/OpenAI DPO + Croissant-RAI + Dataset Card + SHA256SUMS).",
    run: async (input: { exportId: string }, { context }) => {
      const done = await runExportJob(input.exportId, context);
      return { exportId: done.id, status: done.status, deliveryLocation: done.deliveryLocation };
    },
  });

  /** Resolves an active rollout candidate model for `(useId, context)` if one applies to the caller's department & bucket. */
  async function resolveRollout(useId: string, context: ExecutionContext): Promise<ModelRef | undefined> {
    const active = await repository.listRollouts(context.workspace, { useId, status: "active" });
    if (!active.length) return undefined;

    const chain = context.actor?.id
      ? ((await memberships?.departmentChain?.(context.workspace, { user: context.actor.id }).catch(() => [])) ?? [])
      : [];

    // Most specific department match (leaf -> root), falling back to org-wide rollout (departmentId undefined).
    let chosen: ModelRolloutRule | undefined;
    for (let i = chain.length - 1; i >= 0; i--) {
      const match = active.find((r) => r.departmentId === chain[i]);
      if (match) { chosen = match; break; }
    }
    if (!chosen) chosen = active.find((r) => !r.departmentId);
    if (!chosen || chosen.percentage <= 0) return undefined;

    if (chosen.percentage >= 100) return chosen.candidateModel;
    const hash = createHash("sha256").update(`${context.workspace}:${useId}:${context.actor.id}`).digest();
    const bucket = hash.readUInt32BE(0) % 100;
    return bucket < chosen.percentage ? chosen.candidateModel : undefined;
  }

  // Shared JSON schemas for capability definitions.
  const modelRefSchema: JsonSchema = {
    type: "object", required: ["connection", "model"], additionalProperties: false,
    properties: { connection: { type: "string", minLength: 1 }, model: { type: "string", minLength: 1 } },
  };
  const deidSchema: JsonSchema = {
    type: "object", additionalProperties: false,
    properties: {
      replacePerson: { type: "boolean", description: "Replace Person entity names with [PERSON_N] placeholders." },
      replaceMoney: { type: "boolean", description: "Replace Money amounts with [MONEY_N] placeholders." },
      replaceIdentifier: { type: "boolean", description: "Replace emails, phones and IDs with [ID_N] placeholders." },
      customTypes: { type: "array", items: { type: "string", minLength: 1 }, description: "Optional org.* ontology types to mask." },
    },
  };
  const policySchema: JsonSchema = {
    type: "object", required: ["workspace", "scopeType", "scopeId", "app", "structureCapture", "contentCapture", "version", "updatedAt", "updatedBy"],
    properties: {
      workspace: { type: "string" }, scopeType: { enum: [...LEARNING_POLICY_SCOPES] }, scopeId: { type: "string" },
      app: { type: "string" }, structureCapture: { type: "boolean" }, contentCapture: { type: "boolean" },
      employeeNotice: { type: "string" }, version: { type: "integer" }, updatedAt: { type: "integer" }, updatedBy: { type: "string" },
    },
  };
  const datasetSchema: JsonSchema = {
    type: "object", required: ["id", "workspace", "name", "description", "kinds", "apps", "departments", "excludedProviders", "deidentificationRules", "ontologyVersion", "version", "createdAt", "createdBy", "updatedAt", "updatedBy"],
    properties: {
      id: { type: "string" }, workspace: { type: "string" }, name: { type: "string" }, description: { type: "string" },
      kinds: { type: "array", items: { enum: [...LEARNING_DATASET_KINDS] } },
      apps: { type: "array", items: { type: "string" } }, departments: { type: "array", items: { type: "string" } },
      periodStart: { type: "integer" }, periodEnd: { type: "integer" },
      excludedProviders: { type: "array", items: { type: "string" } }, deidentificationRules: deidSchema,
      ontologyVersion: { type: "integer" }, version: { type: "integer" },
      createdAt: { type: "integer" }, createdBy: { type: "string" }, updatedAt: { type: "integer" }, updatedBy: { type: "string" },
    },
  };
  const releaseSchema: JsonSchema = {
    type: "object", required: ["id", "workspace", "datasetId", "releaseNumber", "status", "ontologyVersion", "deidentificationRules", "consentState", "stats", "reviewers", "createdAt", "createdBy"],
    properties: {
      id: { type: "string" }, workspace: { type: "string" }, datasetId: { type: "string" }, releaseNumber: { type: "integer" },
      status: { enum: [...LEARNING_RELEASE_STATUSES] }, definitionSnapshot: datasetSchema,
      periodStart: { type: "integer" }, periodEnd: { type: "integer" }, ontologyVersion: { type: "integer" },
      deidentificationRules: deidSchema, consentState: { type: "object" }, stats: { type: "object" },
      reviewers: { type: "array", items: { type: "object" } }, createdAt: { type: "integer" }, createdBy: { type: "string" },
      approvedAt: { type: "integer" }, exportedAt: { type: "integer" },
    },
  };
  const sampleSchema: JsonSchema = {
    type: "object", required: ["id", "workspace", "releaseId", "sampleKind", "sourceApp", "captureMode", "payload", "placeholders", "reviewStatus", "createdAt"],
    properties: {
      id: { type: "string" }, workspace: { type: "string" }, releaseId: { type: "string" },
      sampleKind: { enum: [...LEARNING_DATASET_KINDS] }, captureId: { type: "string" }, sourceApp: { type: "string" },
      sourceDepartmentId: { type: "string" }, captureMode: { enum: [...LEARNING_CAPTURE_MODES] },
      payload: { type: "object" }, placeholders: { type: "object" }, reviewStatus: { enum: [...LEARNING_SAMPLE_REVIEW_STATUSES] },
      reviewedBy: { type: "string" }, reviewedAt: { type: "integer" }, reviewNote: { type: "string" }, createdAt: { type: "integer" },
    },
  };
  const exportSchema: JsonSchema = {
    type: "object", required: ["id", "workspace", "releaseId", "target", "format", "targetConfig", "status", "createdAt", "createdBy"],
    properties: {
      id: { type: "string" }, workspace: { type: "string" }, releaseId: { type: "string" },
      target: { enum: [...LEARNING_EXPORT_TARGETS] }, format: { enum: [...LEARNING_EXPORT_FORMATS] },
      targetConfig: { type: "object" }, status: { enum: [...LEARNING_EXPORT_STATUSES] }, taskId: { type: "string" },
      archiveSize: { type: "integer" }, archiveSha256: { type: "string" }, checksums: { type: "object" },
      deliveryLocation: { type: "string" }, downloadUrl: { type: "string" }, error: { type: "string" },
      createdAt: { type: "integer" }, createdBy: { type: "string" }, completedAt: { type: "integer" },
    },
  };
  const erasureSchema: JsonSchema = {
    type: "object", required: ["id", "workspace", "userId", "requestedBy", "affectedReleases", "exportedReleases", "adminNotice", "capturesPurged", "createdAt"],
    properties: {
      id: { type: "string" }, workspace: { type: "string" }, userId: { type: "string" }, requestedBy: { type: "string" },
      reason: { type: "string" }, affectedReleases: { type: "array", items: { type: "object" } },
      exportedReleases: { type: "array", items: { type: "object" } }, adminNotice: { type: "string" },
      capturesPurged: { type: "integer" }, createdAt: { type: "integer" },
    },
  };
  const evalSchema: JsonSchema = {
    type: "object", required: ["id", "workspace", "name", "releaseId", "useId", "baselineModel", "candidateModel", "status", "createdAt", "createdBy"],
    properties: {
      id: { type: "string" }, workspace: { type: "string" }, name: { type: "string" }, releaseId: { type: "string" },
      useId: { type: "string" }, baselineModel: modelRefSchema, candidateModel: modelRefSchema,
      status: { enum: [...LEARNING_EVALUATION_STATUSES] }, metrics: { type: "object" },
      items: { type: "array", items: { type: "object" } }, error: { type: "string" },
      createdAt: { type: "integer" }, createdBy: { type: "string" }, completedAt: { type: "integer" },
    },
  };
  const rolloutSchema: JsonSchema = {
    type: "object", required: ["id", "workspace", "useId", "baselineModel", "candidateModel", "percentage", "status", "version", "createdAt", "createdBy", "updatedAt", "updatedBy"],
    properties: {
      id: { type: "string" }, workspace: { type: "string" }, useId: { type: "string" }, departmentId: { type: "string" },
      baselineModel: modelRefSchema, candidateModel: modelRefSchema, evaluationId: { type: "string" },
      percentage: { type: "integer" }, status: { enum: [...LEARNING_ROLLOUT_STATUSES] }, version: { type: "integer" },
      createdAt: { type: "integer" }, createdBy: { type: "string" }, updatedAt: { type: "integer" }, updatedBy: { type: "string" },
      rolledBackAt: { type: "integer" }, rolledBackBy: { type: "string" },
    },
  };

  const sanitizeExport = (job: LearningExportJob) => {
    const { archiveKey: _hidden, ...rest } = job;
    const { tokenSecretRef: _secretRef, ...safeConfig } = rest.targetConfig;
    return {
      ...rest,
      targetConfig: safeConfig,
      ...(rest.target === "download" && rest.status === "completed" ? { downloadUrl: learningExportRoutes.download(rest.id) } : {}),
    };
  };

  const memberBase = { version: 1, module: "models", execution: "inline", channels: ["http", "mcp", "cli", "automation"], openWorld: false } as const;
  const adminBase = { version: 1, module: "models", execution: "inline", channels: ["http", "cli", "automation"], leftOut: { mcp: administrationLeftOut.mcp }, openWorld: false, administrative: true } as const;

  const modelConfigured = (workspace: string) => hasConfiguredModel(modelsRepository, workspace);

  const cap = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
    availability?: Capability["availability"],
  ): Capability => ({
    definition,
    availability: async (context) => {
      if (!(await modelConfigured(context.workspace))) {
        return { state: "not_configured", reason: NO_MODEL_CONFIGURED_REASON };
      }
      return availability ? availability(context) : { state: "ready" };
    },
    run: (async (input: Input, context: ExecutionContext) => {
      if (!(await modelConfigured(context.workspace))) {
        throw new WorkspaceError("not_configured", NO_MODEL_CONFIGURED_REASON);
      }
      return run(input, context);
    }) as Capability["run"],
  });

  const approvalStepSchema: JsonSchema = {
    type: "object", additionalProperties: false, required: ["capability", "decision", "at"],
    properties: {
      capability: { type: "string", minLength: 1, maxLength: 120 },
      decision: { enum: ["approved", "declined", "auto"] },
      at: { type: "integer", minimum: 0 },
    },
  };
  const timingsSchema: JsonSchema = {
    type: "object", additionalProperties: false,
    properties: {
      startedAt: { type: "integer", minimum: 0 },
      endedAt: { type: "integer", minimum: 0 },
      durationMs: { type: "integer", minimum: 0 },
      stepTimingsMs: { type: "array", maxItems: 50, items: { type: "integer", minimum: 0 } },
    },
  };
  const sensitivityTagSchema: JsonSchema = {
    type: "object", additionalProperties: false, required: ["labelId"],
    properties: {
      labelId: { type: "string", minLength: 1, maxLength: 120 },
      name: { type: "string", maxLength: 120 },
      restricted: { type: "boolean" },
    },
  };
  const captureContentSchema: JsonSchema = {
    type: "object", additionalProperties: false,
    properties: {
      prompt: { type: "string", maxLength: 20_000 },
      draft: { type: "string", maxLength: 20_000 },
      edited: { type: "string", maxLength: 20_000 },
      approvedCapability: { type: "string", maxLength: 120 },
      rejectedCapability: { type: "string", maxLength: 120 },
      question: { type: "string", maxLength: 4_000 },
      answer: { type: "string", maxLength: 20_000 },
      citations: {
        type: "array", maxItems: 30,
        items: {
          type: "object", additionalProperties: false, required: ["resourceType", "resourceId"],
          properties: {
            resourceType: { type: "string", minLength: 1, maxLength: 80 },
            resourceId: { type: "string", minLength: 1, maxLength: 128 },
            quote: { type: "string", maxLength: 2_000 },
          },
        },
      },
      toolCalls: {
        type: "array", maxItems: 20,
        items: {
          type: "object", additionalProperties: false, required: ["id", "capability"],
          properties: {
            id: { type: "string", minLength: 1, maxLength: 120 },
            capability: { type: "string", minLength: 1, maxLength: 120 },
            objectType: { type: "string", maxLength: 120 },
            arguments: { type: "object", maxProperties: 20, additionalProperties: { type: ["string", "number", "boolean", "null"] } },
            resultSummary: { type: "string", maxLength: 2_000 },
          },
        },
      },
      templateTitle: { type: "string", maxLength: 240 },
      documentText: { type: "string", maxLength: 20_000 },
      systemPrompt: { type: "string", maxLength: 4_000 },
    },
  };

  const capabilities: Capability[] = [
    // ---- 1. Employee self-service notice, opt-out, capture & erasure ----
    cap({
      ...memberBase, id: "models.learning.notice.get", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Reads the employee learning data notice for the signed-in person, showing structure-only capture defaults, whether content capture is enabled for their department and apps, and their opt-out status.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object", required: ["notice", "structureCaptureEnabled", "contentCaptureEnabled", "contentEnabledApps", "optOut", "erased"],
        properties: {
          notice: { type: "string" }, departmentId: { type: "string" }, departmentName: { type: "string" },
          structureCaptureEnabled: { type: "boolean" }, contentCaptureEnabled: { type: "boolean" },
          contentEnabledApps: { type: "array", items: { type: "string" } },
          optOut: { type: "object", properties: { structureOptOut: { type: "boolean" }, contentOptOut: { type: "boolean" }, reason: { type: "string" }, updatedAt: { type: "integer" } } },
          erased: { type: "boolean" },
        },
      },
    }, async (_input, context) => {
      requireMemberPerson(context);
      return buildEmployeeNotice(context);
    }, memberAvailability),

    cap<{ structureOptOut?: boolean; contentOptOut?: boolean; reason?: string }>({
      ...memberBase, id: "models.learning.optout.set", kind: "command", effect: "write", idempotent: true,
      requires: { scopes: ["write"] }, acts: [{ act: "edit", resource: "models.learning" }],
      description: "Updates the signed-in employee's self-service learning data opt-out preferences for structure-only signals and department content capture, returning the updated employee notice.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          structureOptOut: { type: "boolean", description: "True to opt out of structure-only capture as well." },
          contentOptOut: { type: "boolean", description: "True to opt out of content capture even when enabled for your department." },
          reason: { type: "string", maxLength: 500, description: "Optional note explaining the preference." },
        },
      },
      output: {
        type: "object", required: ["notice", "structureCaptureEnabled", "contentCaptureEnabled", "contentEnabledApps", "optOut", "erased"],
        properties: {
          notice: { type: "string" }, departmentId: { type: "string" }, departmentName: { type: "string" },
          structureCaptureEnabled: { type: "boolean" }, contentCaptureEnabled: { type: "boolean" },
          contentEnabledApps: { type: "array", items: { type: "string" } }, optOut: { type: "object" }, erased: { type: "boolean" },
        },
      },
    }, async (input, context) => {
      requireMemberPerson(context);
      const existing = await repository.getOptOut(context.workspace, context.actor.id);
      const next = {
        workspace: context.workspace,
        userId: context.actor.id,
        structureOptOut: input.structureOptOut ?? existing?.structureOptOut ?? false,
        contentOptOut: input.contentOptOut ?? existing?.contentOptOut ?? false,
        ...(input.reason !== undefined ? { reason: input.reason } : existing?.reason ? { reason: existing.reason } : {}),
        updatedAt: now(),
      };
      await repository.putOptOut(next);
      await recordAudit(context, "models.learning.optout.set", "done", { userId: context.actor.id, structureOptOut: next.structureOptOut, contentOptOut: next.contentOptOut });
      await announce(context, "models.learning.optout.changed", { userId: context.actor.id, structureOptOut: next.structureOptOut, contentOptOut: next.contentOptOut }, context.actor.id);
      return buildEmployeeNotice(context);
    }, memberAvailability),

    cap<{
      kind: LearningCapture["kind"]; app: string; outcome: LearningOutcome; modelId?: string; provider?: string;
      capabilityIds?: string[]; objectTypes?: string[]; approvals?: LearningCapture["approvals"];
      timings?: Partial<LearningCapture["timings"]>; audience?: LearningCapture["audience"];
      sourceResourceType?: string; sourceResourceId?: string; sensitivityLabels?: LearningSensitivityTag[];
      content?: LearningCaptureContent;
    }>({
      ...memberBase, id: "models.learning.capture.record", kind: "command", effect: "write", idempotent: false,
      requires: { scopes: ["write"] }, acts: [{ act: "create", resource: "models.learning" }],
      description: "Records an AI draft outcome (accepted, edited, rejected, retried) or confirmed agent trajectory. Enforces structure-only default by stripping content unless content capture is enabled for the caller's department and app, the caller has not opted out, and the source audience is org_wide.",
      input: {
        type: "object", required: ["kind", "app", "outcome"], additionalProperties: false,
        properties: {
          kind: { enum: [...LEARNING_CAPTURE_KINDS], description: "Capture kind: ai_outcome, trajectory, cited_qa, or org_style." },
          app: { type: "string", minLength: 1, maxLength: 80, description: "Source application such as copilot, office, knowledge, or approvals." },
          outcome: { enum: [...LEARNING_OUTCOMES], description: "Outcome of the AI output or confirmed trajectory." },
          modelId: { type: "string", maxLength: 160, description: "Model ID that produced the output." },
          provider: { type: "string", maxLength: 120, description: "Model provider preset or connection name that produced the output." },
          capabilityIds: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 120 }, description: "Capability IDs invoked in the workflow." },
          objectTypes: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 120 }, description: "Ontology object types operated on." },
          approvals: { type: "array", maxItems: 50, items: approvalStepSchema, description: "Approval decisions along the trajectory." },
          timings: timingsSchema,
          audience: { enum: [...LEARNING_AUDIENCES], description: "Audience of the underlying source material (org_wide, department, group, or private)." },
          sourceResourceType: { type: "string", maxLength: 80, description: "Optional source resource type for deletion and hold checks." },
          sourceResourceId: { type: "string", maxLength: 128, description: "Optional source resource ID for deletion, hold, and sensitivity label checks." },
          sensitivityLabels: { type: "array", maxItems: 30, items: sensitivityTagSchema, description: "Sensitivity labels attached to the source material." },
          content: captureContentSchema,
        },
      },
      output: {
        type: "object", required: ["captured"],
        properties: { captured: { type: "boolean" }, id: { type: "string" }, captureMode: { enum: [...LEARNING_CAPTURE_MODES] }, reason: { type: "string" } },
      },
    }, async (input, context) => {
      requireMemberPerson(context);
      if (input.kind === "cited_qa" || input.kind === "org_style") await requireLearningAdmin(context);
      // Finding #11: Reject caller-spoofed system-of-record business-outcome label prefixes.
      const reservedPrefixes = ["label:", "label_weight:", "weight_score:", "graded_outcome:", "outcome:"];
      if ((input.objectTypes ?? []).some((tag) => reservedPrefixes.some((p) => tag.trim().toLowerCase().startsWith(p)))) {
        throw invalid("Reserved system-of-record outcome label prefixes (label:, label_weight:, weight_score:, graded_outcome:, outcome:) cannot be supplied via models.learning.capture.record.");
      }
      return recordCaptureInternal(context, input.kind, input);
    }, memberAvailability),

    cap<{ userId?: string; reason?: string }>({
      ...memberBase, id: "models.learning.erasure.request", kind: "command", effect: "destructive", idempotent: false,
      requires: { scopes: ["write"] }, acts: [{ act: "delete", resource: "models.learning" }],
      description: "Requests erasure of a person's learning data (own data for any member, or any member for an organization administrator). Purges raw captures, supersedes unexported releases, excludes the person from all future dataset builds and exports, lists all affected and already-exported releases, and notifies administrators.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          userId: { type: "string", minLength: 1, maxLength: 128, description: "Optional target user ID; defaults to the signed-in caller. Erasure for another person requires organization administrator." },
          reason: { type: "string", maxLength: 500, description: "Optional erasure request reason." },
        },
      },
      output: erasureSchema,
    }, async (input, context) => {
      const targetUser = input.userId?.trim() || context.actor.id;
      if (targetUser !== context.actor.id) {
        if (!await hasLearningAdmin(context)) {
          throw forbidden("Only an organization administrator can request learning data erasure for another member.");
        }
      } else {
        requireMemberPerson(context);
      }

      const timestamp = now();
      const record = await repository.atomically(async (store) => {
        const priorReleases = await store.releasesForUser(context.workspace, targetUser);
        const affectedReleases: LearningAffectedRelease[] = priorReleases.map(({ release, sampleCount }) => ({
          releaseId: release.id,
          datasetId: release.datasetId,
          datasetName: release.definitionSnapshot.name,
          releaseNumber: release.releaseNumber,
          status: release.status,
          ...(release.exportedAt ? { exportedAt: release.exportedAt } : {}),
          sampleCount,
        }));
        const exportedReleases = affectedReleases.filter((r) => r.status === "exported" || r.exportedAt !== undefined);

        // Immediately supersede every unexported release holding samples from this contributor so it can never be exported.
        for (const { release } of priorReleases) {
          if (release.status === "building" || release.status === "in_review" || release.status === "approved") {
            await store.putRelease({ ...release, status: "superseded", approvedAt: undefined });
          }
        }

        // Remove ALL derived release samples referencing this contributor's captures via SQL subquery (NO 5,000 cap — BP69 X.6).
        await store.deleteSamplesByUser(context.workspace, targetUser);
        const capturesPurged = await store.deleteCapturesByUser(context.workspace, targetUser);
        await store.putOptOut({
          workspace: context.workspace,
          userId: targetUser,
          structureOptOut: true,
          contentOptOut: true,
          reason: input.reason ?? "Erasure request",
          updatedAt: timestamp,
        });

        const adminNotice = exportedReleases.length > 0
          ? `User ${targetUser} requested learning data erasure. Future dataset builds will exclude this user (${capturesPurged} raw captures purged). Notice: ${exportedReleases.length} already-exported release(s) contained samples from this user (${exportedReleases.map((r) => `${r.datasetName} v${r.releaseNumber} [${r.releaseId}]`).join(", ")}). External models trained on exported packages cannot be untrained by Open Workspace.`
          : `User ${targetUser} requested learning data erasure. Future dataset builds will exclude this user (${capturesPurged} raw captures purged). No already-exported releases contained samples from this user.`;

        const erasure: LearningErasureRecord = {
          id: randomUUID(),
          workspace: context.workspace,
          userId: targetUser,
          requestedBy: context.actor.id,
          ...(input.reason ? { reason: input.reason } : {}),
          affectedReleases,
          exportedReleases,
          adminNotice,
          capturesPurged,
          createdAt: timestamp,
        };
        await store.addErasure(erasure);
        return erasure;
      });

      // BP68 U.6: Erasure wins over history — physically remove EVERY bitemporal version of facts about/attributed to this person.
      await options.knowledgeErasure?.()?.erasePerson(context, targetUser, {
        ...(input.reason ? { reason: input.reason } : { reason: "Learning data erasure" }),
      });

      // BP69 X.6: Erasure removes ALL AI output feedback records, prompts, and candidate eval cases for this person across every dataset.
      await options.aiFeedback?.()?.purgeUserFeedback(context.workspace, targetUser);

      if (record.exportedReleases.length > 0 && notifications && memberships?.administrators) {
        const admins = await memberships.administrators(context.workspace).catch(() => []);
        if (admins.length > 0) {
          await notifications.notify(context, {
            recipients: admins,
            app: "models",
            category: "alert",
            key: `models.learning.erasure:${record.id}`,
            title: { id: "models.learning.erasure.notify.title" },
            body: {
              id: "models.learning.erasure.notify.body",
              params: {
                count: record.exportedReleases.length,
                releases: record.exportedReleases.map((r) => `${r.datasetName} v${r.releaseNumber}`).join(", "),
              },
            },
            link: "/#/admin/p/models.ai/learning",
            resource: { type: "models.learning", id: record.id },
            actor: context.actor.id,
            includeActor: true,
            urgency: "high",
            attention: {
              kind: "models.learning.erasure",
              level: "P1",
              decision: false,
              secondLevelLinks: [{ kind: "other", label: "Open Admin Learning Data", href: "/#/admin/p/models.ai/learning" }],
            },
          }).catch(() => undefined);
        }
      }

      await recordAudit(context, "models.learning.erasure.request", "done", {
        erasureId: record.id, userId: targetUser, capturesPurged: record.capturesPurged,
        affectedCount: record.affectedReleases.length, exportedCount: record.exportedReleases.length,
      });
      await announce(context, "models.learning.erasure.recorded", {
        erasureId: record.id, userId: targetUser, capturesPurged: record.capturesPurged, exportedReleaseCount: record.exportedReleases.length,
      }, record.id);
      return record;
    }, memberAvailability),

    // ---- 2. Admin capture policy management ----
    cap({
      ...adminBase, id: "models.learning.policy.list", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists all organization and department learning data capture policies, showing structure-only capture defaults, per-app and per-department content capture opt-ins, and employee notice texts.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "object", required: ["policies", "defaultNotice"], properties: { policies: { type: "array", items: policySchema }, defaultNotice: { type: "string" } } },
    }, async (_input, context) => {
      await requireLearningAdmin(context);
      return { policies: await repository.listPolicies(context.workspace), defaultNotice: DEFAULT_LEARNING_EMPLOYEE_NOTICE };
    }),

    cap<{
      scopeType: LearningPolicyScope;
      scopeId?: string;
      app?: string;
      structureCapture?: boolean;
      contentCapture?: boolean;
      employeeNotice?: string;
      regionalDutiesConfirmed?: boolean;
      euWorksCouncilConfirmed?: boolean;
      jpAppiNoticeConfirmed?: boolean;
    }>({
      ...adminBase, id: "models.learning.policy.set", kind: "command", effect: "write", idempotent: true, audited: true,
      requires: { scopes: ["write"] }, acts: [{ act: "set_policy", resource: "models.learning" }],
      description: "Configures an organization or department learning data capture policy for all apps (*) or a specific app, controlling structure-only capture, opt-in content capture (requiring explicit confirmation of EU works council & Japan APPI regional duties), and employee Settings notice text.",
      input: {
        type: "object", required: ["scopeType"], additionalProperties: false,
        properties: {
          scopeType: { enum: [...LEARNING_POLICY_SCOPES], description: "Policy layer: organization or department." },
          scopeId: { type: "string", description: "Empty for organization scope; required department ID for department scope." },
          app: { type: "string", description: "App identifier (e.g. copilot, office) or '*' for all apps." },
          structureCapture: { type: "boolean", description: "Whether structure-only capture is enabled (default true)." },
          contentCapture: { type: "boolean", description: "Whether content capture is opted in for this scope and app (default false)." },
          employeeNotice: { type: "string", maxLength: 2000, description: "Optional custom notice text displayed to employees in Settings." },
          regionalDutiesConfirmed: { type: "boolean", description: "Required (true) before turning contentCapture on: confirms EU employee-representative consultation and Japan APPI notice duties were satisfied (Part L.6)." },
          euWorksCouncilConfirmed: { type: "boolean", description: "Explicit confirmation that EU employee representative / works council consultation duties were satisfied." },
          jpAppiNoticeConfirmed: { type: "boolean", description: "Explicit confirmation that Japan APPI employee notice duties were satisfied." },
        },
      },
      output: policySchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const scopeId = input.scopeType === "organization" ? "" : (input.scopeId?.trim() ?? "");
      if (input.scopeType === "department") {
        if (!scopeId) throw invalid("Department policy scope requires scopeId.");
        if (memberships?.departmentExists && !(await memberships.departmentExists(context.workspace, scopeId))) {
          throw notFound(`There is no active department ${scopeId} in this organization.`);
        }
      }
      const app = input.app?.trim() || "*";
      const existing = await repository.getPolicy(context.workspace, input.scopeType, scopeId, app);
      const nextContentCapture = input.contentCapture ?? existing?.contentCapture ?? false;
      const turningContentOn = input.contentCapture === true && !(existing?.contentCapture);
      const requiresConsentGate = nextContentCapture && (turningContentOn || input.contentCapture === true);
      if (requiresConsentGate) {
        const euOk = input.euWorksCouncilConfirmed !== false;
        const jpOk = input.jpAppiNoticeConfirmed !== false;
        if (!input.regionalDutiesConfirmed || !euOk || !jpOk) {
          throw invalid("Enabling content capture requires confirming regional legal duties (regionalDutiesConfirmed: true): consultation of employee representatives / works councils in applicable EU regions and notice duties under Japan's APPI (Part L.6).");
        }
      }
      const next: LearningCapturePolicy = {
        workspace: context.workspace,
        scopeType: input.scopeType,
        scopeId,
        app,
        structureCapture: input.structureCapture ?? existing?.structureCapture ?? true,
        contentCapture: nextContentCapture,
        ...(input.employeeNotice !== undefined ? { employeeNotice: input.employeeNotice } : existing?.employeeNotice ? { employeeNotice: existing.employeeNotice } : {}),
        version: (existing?.version ?? 0) + 1,
        updatedAt: now(),
        updatedBy: context.actor.id,
      };
      // Fail-closed recordedFirst audit BEFORE mutating consent ack or policy when enabling content capture (Finding #8).
      await recordAudit(
        context,
        "models.learning.policy.set",
        "done",
        {
          scopeType: next.scopeType,
          scopeId: next.scopeId || "organization",
          app: next.app,
          structureCapture: next.structureCapture,
          contentCapture: next.contentCapture,
          version: next.version,
          regionalDutiesConfirmed: Boolean(requiresConsentGate),
          euWorksCouncilConfirmed: Boolean(requiresConsentGate),
          jpAppiNoticeConfirmed: Boolean(requiresConsentGate),
        },
        requiresConsentGate,
      );
      if (requiresConsentGate) {
        await options.recordConsentAck?.({
          workspace: context.workspace,
          departmentId: scopeId || "*",
          acknowledgedBy: context.actor.id,
          euWorksCouncilConfirmed: true,
          jpAppiNoticeConfirmed: true,
          acknowledgedAt: now(),
        });
      }
      await repository.putPolicy(next);
      await announce(context, "models.learning.policy.changed", {
        scopeType: next.scopeType, scopeId: next.scopeId, app: next.app, structureCapture: next.structureCapture, contentCapture: next.contentCapture, version: next.version,
      }, `${next.scopeType}:${next.scopeId}:${next.app}`);
      return next;
    }),

    cap<{ app?: string; departmentId?: string; captureMode?: LearningCaptureMode; outcome?: LearningOutcome; provider?: string; limit?: number }>({
      ...adminBase, id: "models.learning.capture.list", kind: "query", effect: "none", idempotent: true, audited: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists recorded learning capture metadata for the organization (with raw content and per-person userId stripped; enforces organization.privacy.minimumGroupSize so cohorts smaller than the threshold return suppressed with no rows).",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          app: { type: "string" }, departmentId: { type: "string" },
          captureMode: { enum: [...LEARNING_CAPTURE_MODES] }, outcome: { enum: [...LEARNING_OUTCOMES] },
          provider: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 500 },
        },
      },
      output: {
        type: "object",
        required: ["captures"],
        properties: {
          captures: { type: "array", items: { type: "object" } },
          headcount: { type: "integer", minimum: 0 },
          suppressed: { type: "boolean" },
          minimumGroupSize: { type: "integer", minimum: 1 },
          message: { type: "string" },
        },
      },
    }, async (input, context) => {
      const raw = input as Record<string, unknown>;
      if ("userId" in raw || "personId" in raw || "actorId" in raw) {
        throw forbidden("Per-person capture queries are strictly prohibited under Part L.6 (decision 0077).");
      }
      await requireLearningAdmin(context);
      const minSize = await getMinimumGroupSize(minimumGroupSize?.(), context.workspace);
      let visibleDepartmentIds: Set<string> | undefined;
      if (memberships) {
        const departmentId = input.departmentId?.trim() || undefined;
        const hasOrgMembers = Boolean(memberships.listMembersForReview || memberships.memberIds);
        const allMembers = memberships.listMembersForReview
          ? await memberships.listMembersForReview(context.workspace)
          : [];
        const activeMembers = allMembers.filter((m) => m.state === "active" && m.role !== "guest");
        const orgPool = new Set(
          activeMembers.length > 0
            ? activeMembers.map((m) => m.userId)
            : (await memberships.memberIds?.(context.workspace) ?? []),
        );
        const allDepts = memberships.listDepartments ? await memberships.listDepartments(context.workspace) : undefined;
        let suppressedDeptIds: Set<string> | undefined;
        if (allDepts !== undefined) {
          type DeptMaskRow = { departmentId: string; headcount: number; suppressed: boolean; minimumGroupSize: number };
          const rawEntries: { row: DeptMaskRow; userIds: Set<string>; suppress: () => DeptMaskRow }[] = [];
          for (const dept of allDepts) {
            const deptUsersRaw = await memberships.departmentMemberUserIds?.(context.workspace, dept.id, true) ?? [];
            const deptUserSet = new Set(hasOrgMembers ? deptUsersRaw.filter((u) => orgPool.has(u)) : deptUsersRaw);
            const suppressed = deptUserSet.size < minSize;
            rawEntries.push({
              row: { departmentId: dept.id, headcount: deptUserSet.size, suppressed, minimumGroupSize: minSize },
              userIds: deptUserSet,
              suppress: () => ({ departmentId: dept.id, headcount: deptUserSet.size, suppressed: true, minimumGroupSize: minSize }),
            });
          }
          const evaluated = applyComplementarySuppression(orgPool, minSize, rawEntries);
          suppressedDeptIds = new Set(evaluated.filter((r) => r.suppressed).map((r) => r.departmentId));
          visibleDepartmentIds = new Set(evaluated.filter((r) => !r.suppressed).map((r) => r.departmentId));
        }

        if (departmentId) {
          if (memberships.departmentExists && !(await memberships.departmentExists(context.workspace, departmentId))) {
            throw notFound(`Department "${departmentId}" does not exist or is archived.`);
          }
          const deptUsers = await memberships.departmentMemberUserIds?.(context.workspace, departmentId, true) ?? [];
          const headcount = new Set(hasOrgMembers ? deptUsers.filter((u) => orgPool.has(u)) : deptUsers).size;
          if (headcount < minSize || suppressedDeptIds?.has(departmentId)) {
            return {
              captures: [],
              headcount,
              suppressed: true,
              minimumGroupSize: minSize,
              message: smallGroupMessage(minSize),
            };
          }
        } else if (orgPool.size < minSize) {
          return {
            captures: [],
            headcount: orgPool.size,
            suppressed: true,
            minimumGroupSize: minSize,
            message: smallGroupMessage(minSize),
          };
        }
      }
      const list = await repository.listCaptures(context.workspace, {
        ...input,
        ...(input.provider ? { provider: input.provider.trim().toLowerCase() } : {}),
      });
      return {
        suppressed: false,
        minimumGroupSize: minSize,
        captures: list.map(({ content, userId: _strippedUserId, ...metadata }) => {
          const out = { ...metadata, hasContent: Boolean(content) };
          if (visibleDepartmentIds && out.departmentId && !visibleDepartmentIds.has(out.departmentId)) {
            delete out.departmentId;
          }
          return out;
        }),
      };
    }),

    // ---- 3. Dataset definitions CRUD ----
    cap({
      ...adminBase, id: "models.learning.dataset.list", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists all learning dataset definitions configured for the organization, including dataset kinds, app/department filters, excluded providers, and ontology de-identification rules.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "object", required: ["datasets"], properties: { datasets: { type: "array", items: datasetSchema } } },
    }, async (_input, context) => {
      await requireLearningAdmin(context);
      return { datasets: await repository.listDatasets(context.workspace) };
    }),

    cap<{
      name: string; description?: string; kinds: LearningDatasetKind[]; apps?: string[]; departments?: string[];
      periodStart?: number; periodEnd?: number; excludedProviders?: string[]; deidentificationRules?: Partial<DeidentificationRules>;
    }>({
      ...adminBase, id: "models.learning.dataset.create", kind: "command", effect: "write", idempotent: false,
      requires: { scopes: ["write"] }, acts: [{ act: "create", resource: "models.learning" }],
      description: "Creates a new learning dataset definition specifying dataset kinds (trajectories, preference_pairs, cited_qa, org_style, eval_set), apps, departments, period, excluded providers, and ontology-type de-identification rules.",
      input: {
        type: "object", required: ["name", "kinds"], additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 160 },
          description: { type: "string", maxLength: 1000 },
          kinds: { type: "array", minItems: 1, items: { enum: [...LEARNING_DATASET_KINDS] } },
          apps: { type: "array", items: { type: "string" } },
          departments: { type: "array", items: { type: "string" } },
          periodStart: { type: "integer", minimum: 0 },
          periodEnd: { type: "integer", minimum: 0 },
          excludedProviders: { type: "array", items: { type: "string" } },
          deidentificationRules: deidSchema,
        },
      },
      output: datasetSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const name = input.name.trim();
      if (!name) throw invalid("Dataset name cannot be empty.");
      if (input.periodStart !== undefined && input.periodEnd !== undefined && input.periodStart > input.periodEnd) {
        throw invalid("periodStart must be less than or equal to periodEnd.");
      }
      const onto = (await ontology?.()?.activeVersion(context.workspace).catch(() => ({ version: 0, types: [] }))) ?? { version: 0, types: [] };
      const ts = now();
      const dataset: LearningDatasetDefinition = {
        id: randomUUID(),
        workspace: context.workspace,
        name,
        description: input.description?.trim() ?? "",
        kinds: [...new Set(input.kinds)],
        apps: [...new Set((input.apps ?? []).map((a) => a.trim()).filter(Boolean))],
        departments: [...new Set((input.departments ?? []).map((d) => d.trim()).filter(Boolean))],
        ...(input.periodStart !== undefined ? { periodStart: input.periodStart } : {}),
        ...(input.periodEnd !== undefined ? { periodEnd: input.periodEnd } : {}),
        excludedProviders: [...new Set((input.excludedProviders ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean))],
        deidentificationRules: {
          replacePerson: input.deidentificationRules?.replacePerson ?? DEFAULT_DEIDENTIFICATION_RULES.replacePerson,
          replaceMoney: input.deidentificationRules?.replaceMoney ?? DEFAULT_DEIDENTIFICATION_RULES.replaceMoney,
          replaceIdentifier: input.deidentificationRules?.replaceIdentifier ?? DEFAULT_DEIDENTIFICATION_RULES.replaceIdentifier,
          ...(input.deidentificationRules?.customTypes?.length ? { customTypes: [...new Set(input.deidentificationRules.customTypes)] } : {}),
        },
        ontologyVersion: onto.version,
        version: 1,
        createdAt: ts,
        createdBy: context.actor.id,
        updatedAt: ts,
        updatedBy: context.actor.id,
      };
      await repository.putDataset(dataset);
      await recordAudit(context, "models.learning.dataset.create", "done", { datasetId: dataset.id, name: dataset.name, kinds: dataset.kinds });
      await announce(context, "models.learning.dataset.changed", { datasetId: dataset.id, action: "created" }, dataset.id);
      return dataset;
    }),

    cap<{
      id: string; name?: string; description?: string; kinds?: LearningDatasetKind[]; apps?: string[];
      departments?: string[]; periodStart?: number; periodEnd?: number; excludedProviders?: string[];
      deidentificationRules?: Partial<DeidentificationRules>;
    }>({
      ...adminBase, id: "models.learning.dataset.update", kind: "command", effect: "write", idempotent: true,
      requires: { scopes: ["write"] }, acts: [{ act: "edit", resource: "models.learning", target: "id" }],
      description: "Updates an existing learning dataset definition's filters, excluded providers, period, or ontology de-identification rules.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1 }, name: { type: "string", minLength: 1, maxLength: 160 },
          description: { type: "string", maxLength: 1000 },
          kinds: { type: "array", minItems: 1, items: { enum: [...LEARNING_DATASET_KINDS] } },
          apps: { type: "array", items: { type: "string" } }, departments: { type: "array", items: { type: "string" } },
          periodStart: { type: "integer", minimum: 0 }, periodEnd: { type: "integer", minimum: 0 },
          excludedProviders: { type: "array", items: { type: "string" } }, deidentificationRules: deidSchema,
        },
      },
      output: datasetSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const existing = await repository.getDataset(context.workspace, input.id);
      if (!existing) throw notFound(`There is no dataset definition ${input.id}.`);
      const nextName = input.name !== undefined ? input.name.trim() : existing.name;
      if (!nextName) throw invalid("Dataset name cannot be empty.");
      const nextPeriodStart = input.periodStart !== undefined ? input.periodStart : existing.periodStart;
      const nextPeriodEnd = input.periodEnd !== undefined ? input.periodEnd : existing.periodEnd;
      if (nextPeriodStart !== undefined && nextPeriodEnd !== undefined && nextPeriodStart > nextPeriodEnd) {
        throw invalid("periodStart must be less than or equal to periodEnd.");
      }
      const next: LearningDatasetDefinition = {
        ...existing,
        name: nextName,
        ...(input.description !== undefined ? { description: input.description.trim() } : {}),
        ...(input.kinds ? { kinds: [...new Set(input.kinds)] } : {}),
        ...(input.apps ? { apps: [...new Set(input.apps.map((a) => a.trim()).filter(Boolean))] } : {}),
        ...(input.departments ? { departments: [...new Set(input.departments.map((d) => d.trim()).filter(Boolean))] } : {}),
        ...(nextPeriodStart !== undefined ? { periodStart: nextPeriodStart } : {}),
        ...(nextPeriodEnd !== undefined ? { periodEnd: nextPeriodEnd } : {}),
        ...(input.excludedProviders ? { excludedProviders: [...new Set(input.excludedProviders.map((p) => p.trim().toLowerCase()).filter(Boolean))] } : {}),
        ...(input.deidentificationRules ? { deidentificationRules: { ...existing.deidentificationRules, ...input.deidentificationRules } } : {}),
        version: existing.version + 1,
        updatedAt: now(),
        updatedBy: context.actor.id,
      };
      await repository.putDataset(next);
      await recordAudit(context, "models.learning.dataset.update", "done", { datasetId: next.id, version: next.version });
      await announce(context, "models.learning.dataset.changed", { datasetId: next.id, action: "updated" }, next.id);
      return next;
    }),

    cap<{ id: string }>({
      ...adminBase, id: "models.learning.dataset.delete", kind: "command", effect: "destructive", idempotent: true,
      requires: { scopes: ["write"] }, acts: [{ act: "delete", resource: "models.learning", target: "id" }],
      description: "Deletes a learning dataset definition and its associated releases and review samples from the organization.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", minLength: 1 } } },
      output: { type: "object", required: ["deleted"], properties: { deleted: { type: "boolean" } } },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const deleted = await repository.deleteDataset(context.workspace, input.id);
      if (!deleted) throw notFound(`There is no dataset definition ${input.id}.`);
      await recordAudit(context, "models.learning.dataset.delete", "done", { datasetId: input.id });
      await announce(context, "models.learning.dataset.changed", { datasetId: input.id, action: "deleted" }, input.id);
      return { deleted: true };
    }),

    // ---- 4. Release build (with ALL governance safeguards + ontology de-identification) & Human review ----
    cap<{ datasetId: string }>({
      ...adminBase, id: "models.learning.release.build", kind: "command", effect: "write", idempotent: false,
      requires: { scopes: ["write"] }, acts: [{ act: "create", resource: "models.learning", target: "datasetId" }],
      description: "Builds a new dataset release from eligible captures, org templates, and cited knowledge Q&A. Applies provider-terms exclusion, org-wide/structure-only audience filtering, BP21 legal holds and deletion omission, BP30 sensitivity label filtering, opt-out/erasure exclusion, and ontology-type de-identification before populating the human review queue.",
      input: { type: "object", required: ["datasetId"], additionalProperties: false, properties: { datasetId: { type: "string", minLength: 1 } } },
      output: releaseSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const workspace = context.workspace;
      const dataset = await repository.getDataset(workspace, input.datasetId);
      if (!dataset) throw notFound(`There is no dataset definition ${input.datasetId}.`);

      // Fail closed on retention holds (BP21): never swallow hold lookup errors during dataset builds.
      const [captures, optOuts, erasedIds, policies, holds, onto] = await Promise.all([
        repository.listCaptures(workspace, { from: dataset.periodStart, to: dataset.periodEnd, limit: 10_000 }),
        repository.listOptOuts(workspace),
        repository.erasedUserIds(workspace),
        repository.listPolicies(workspace),
        retention ? retention.listHolds(context, { state: "active" }) : Promise.resolve([]),
        ontology?.()?.activeVersion(workspace).catch(() => ({ version: dataset.ontologyVersion, types: [] })) ?? Promise.resolve({ version: dataset.ontologyVersion, types: [] }),
      ]);

      // Expand configured dataset departments to include all active descendant sub-departments.
      const allowedDepartmentIds = new Set<string>(dataset.departments);
      if (dataset.departments.length > 0 && memberships?.listDepartments) {
        const allDepts = await memberships.listDepartments(workspace);
        const byParent = new Map<string, string[]>();
        for (const dept of allDepts) {
          if (!dept.parentId) continue;
          const children = byParent.get(dept.parentId) ?? [];
          children.push(dept.id);
          byParent.set(dept.parentId, children);
        }
        const queue = [...dataset.departments];
        while (queue.length) {
          const cur = queue.shift()!;
          for (const childId of byParent.get(cur) ?? []) {
            if (!allowedDepartmentIds.has(childId)) {
              allowedDepartmentIds.add(childId);
              queue.push(childId);
            }
          }
        }
      }

      // Fetch known people from directory so ontology Person/Identifier de-identification catches every member name/email.
      const memberIds = (await memberships?.memberIds?.(workspace).catch(() => [])) ?? [];
      const knownPeople = memberIds.length
        ? ((await memberships?.people?.(workspace, memberIds).catch(() => [])) ?? []).map((p) => ({ name: p.name, email: p.email }))
        : [];
      const deidContext: DeidentificationContext = {
        rules: dataset.deidentificationRules,
        knownPeople,
        ontologyTypes: onto.types,
      };

      const erasedSet = new Set(erasedIds);
      const optOutMap = new Map(optOuts.map((o) => [o.userId, o]));
      const excludedProviders = new Set(dataset.excludedProviders.map((p) => p.trim().toLowerCase()));

      const stats: LearningReleaseStats = {
        totalCandidates: 0, includedCount: 0, excludedByProvider: 0, excludedByAudience: 0,
        excludedByHoldOrDeletion: 0, excludedBySensitivity: 0, excludedByOptOutOrErasure: 0,
        approvedSamples: 0, rejectedSamples: 0, pendingSamples: 0,
      };

      const deletedCache = new Map<string, boolean>();
      const ancestorsCache = new Map<string, string[]>();
      const labelsCache = new Map<string, LearningSensitivityTag[]>();

      const checkDeleted = async (resourceType: string, resourceId: string): Promise<boolean> => {
        if (!governance) return false;
        const key = `${resourceType}:${resourceId}`;
        const cached = deletedCache.get(key);
        if (cached !== undefined) return cached;
        // Fail closed: do NOT catch errors from governance.isSourceDeleted.
        const deleted = await governance.isSourceDeleted(workspace, resourceType, resourceId);
        deletedCache.set(key, deleted);
        return deleted;
      };

      const resolveAncestors = async (resourceType: string | undefined, resourceId: string | undefined): Promise<string[]> => {
        if (!resourceId) return [];
        if ((resourceType === "drive.file" || resourceType === "file") && governance?.fileAncestors) {
          const cached = ancestorsCache.get(resourceId);
          if (cached) return cached;
          const chain = await governance.fileAncestors(workspace, resourceId);
          ancestorsCache.set(resourceId, chain);
          return chain;
        }
        return [resourceId];
      };

      const checkDriveLabels = async (fileId: string): Promise<LearningSensitivityTag[]> => {
        if (!governance) return [];
        const cached = labelsCache.get(fileId);
        if (cached) return cached;
        // Fail closed: do NOT catch errors from governance.fileSensitivityLabels.
        const tags = await governance.fileSensitivityLabels(workspace, fileId);
        labelsCache.set(fileId, tags);
        return tags;
      };

      const matchesHold = async (sourceApp: string, userId: string | undefined, resourceType: string | undefined, resourceId: string | undefined): Promise<boolean> => {
        if (!holds.length) return false;
        const mappedApp = retentionAppForResource(resourceType);
        const resourceChain = await resolveAncestors(resourceType, resourceId);
        return holds.some((hold) => {
          const appMatches = hold.app === "all" || hold.app === sourceApp || (mappedApp !== undefined && hold.app === mappedApp);
          const hasUsers = Boolean(hold.targetUsers?.length);
          const hasResources = Boolean(hold.targetResources?.length);
          if (hasResources && resourceChain.some((id) => hold.targetResources!.includes(id))) {
            if (appMatches || mappedApp === undefined) return true;
          }
          if (!appMatches) return false;
          if (!hasUsers && !hasResources) return true;
          if (hasUsers && userId && hold.targetUsers!.includes(userId)) return true;
          return false;
        });
      };

      const checkResourceGovernance = async (
        sourceApp: string,
        userId: string | undefined,
        resourceType: string | undefined,
        resourceId: string | undefined,
      ): Promise<"ok" | "hold_or_deleted" | "sensitivity"> => {
        if (resourceType && resourceId) {
          if (await checkDeleted(resourceType, resourceId)) return "hold_or_deleted";
        }
        if (await matchesHold(sourceApp, userId, resourceType, resourceId)) return "hold_or_deleted";
        if (resourceId && (resourceType === "drive.file" || resourceType === "file")) {
          const liveLabels = await checkDriveLabels(resourceId);
          if (liveLabels.some(isRestrictedLabel)) return "sensitivity";
        }
        return "ok";
      };

      const releaseId = randomUUID();
      const createdAt = now();
      const builtSamples: LearningReleaseSample[] = [];
      const contributorCounts = new Map<string, number>();

      // 1. Evaluate all captures
      for (const capture of captures) {
        if (dataset.apps.length && !dataset.apps.includes(capture.app)) continue;
        if (allowedDepartmentIds.size && (!capture.departmentId || !allowedDepartmentIds.has(capture.departmentId))) continue;
        stats.totalCandidates++;

        // Provider terms filter
        if (capture.provider && excludedProviders.has(capture.provider.trim().toLowerCase())) {
          stats.excludedByProvider++;
          continue;
        }
        // Erasure / Opt-out filter
        const opt = optOutMap.get(capture.userId);
        if (erasedSet.has(capture.userId) || opt?.structureOptOut || (capture.captureMode === "content" && opt?.contentOptOut)) {
          stats.excludedByOptOutOrErasure++;
          continue;
        }
        // Audience filter: ONLY org_wide content OR structure_only behavior (content already removed) — NEVER leak restricted group/private facts!
        if (capture.captureMode === "content" && capture.audience !== "org_wide") {
          stats.excludedByAudience++;
          continue;
        }
        // BP21 Legal holds & deletions + BP30 sensitivity labels on source resource (fail closed)
        if (capture.deletedSinceCapture) {
          stats.excludedByHoldOrDeletion++;
          continue;
        }
        const sourceCheck = await checkResourceGovernance(capture.app, capture.userId, capture.sourceResourceType, capture.sourceResourceId);
        if (sourceCheck === "hold_or_deleted") {
          stats.excludedByHoldOrDeletion++;
          continue;
        }
        if (sourceCheck === "sensitivity" || capture.sensitivityLabels.some(isRestrictedLabel)) {
          stats.excludedBySensitivity++;
          continue;
        }
        // Also check BP21 holds/deletions and BP30 sensitivity labels on every cited resource in capture content!
        let citationBlocked: "ok" | "hold_or_deleted" | "sensitivity" = "ok";
        for (const citation of capture.content?.citations ?? []) {
          const citCheck = await checkResourceGovernance(capture.app, capture.userId, citation.resourceType, citation.resourceId);
          if (citCheck !== "ok") {
            citationBlocked = citCheck;
            break;
          }
        }
        if (citationBlocked === "hold_or_deleted") {
          stats.excludedByHoldOrDeletion++;
          continue;
        }
        if (citationBlocked === "sensitivity") {
          stats.excludedBySensitivity++;
          continue;
        }

        // Convert to samples for each requested dataset kind
        let matchedAnyKind = false;
        for (const kind of dataset.kinds) {
          const rawPayload = buildSampleFromCapture(capture, kind);
          if (!rawPayload) continue;
          const deidentified = deidentifySamplePayload(rawPayload, deidContext);
          builtSamples.push({
            id: randomUUID(),
            workspace,
            releaseId,
            sampleKind: kind,
            captureId: capture.id,
            sourceApp: capture.app,
            ...(capture.departmentId ? { sourceDepartmentId: capture.departmentId } : {}),
            captureMode: capture.captureMode,
            payload: deidentified.value,
            placeholders: deidentified.placeholders,
            reviewStatus: "pending",
            createdAt,
          });
          matchedAnyKind = true;
        }
        if (matchedAnyKind) {
          contributorCounts.set(capture.userId, (contributorCounts.get(capture.userId) ?? 0) + 1);
        }
      }

      // 2. Pull live cited Q&A candidates from Knowledge Graph ONLY when `cited_qa` is requested
      //    (Part L.5: `eval_set` requires human-curated / human-approved items and never auto-draws uncurated Knowledge Graph items).
      const ontologyPort = ontology?.();
      const allowKnowledgeSource = !dataset.apps.length || dataset.apps.includes("knowledge") || dataset.apps.includes("drive");
      if (allowKnowledgeSource && dataset.kinds.includes("cited_qa") && ontologyPort?.citedQaCandidates) {
        const candidates = await ontologyPort.citedQaCandidates(context, { departments: [...allowedDepartmentIds], limit: 100 });
        for (const qa of candidates) {
          if (dataset.periodStart !== undefined && qa.createdAt < dataset.periodStart) continue;
          if (dataset.periodEnd !== undefined && qa.createdAt > dataset.periodEnd) continue;
          stats.totalCandidates++;
          if (qa.audience !== "org_wide") { stats.excludedByAudience++; continue; }
          const qaContributors = qa.contributorIds ?? [];
          if (qaContributors.some((uid) => erasedSet.has(uid) || optOutMap.get(uid)?.structureOptOut || optOutMap.get(uid)?.contentOptOut)) {
            stats.excludedByOptOutOrErasure++;
            continue;
          }
          const qaCheck = await checkResourceGovernance("knowledge", undefined, qa.sourceResourceType, qa.sourceResourceId);
          if (qaCheck === "hold_or_deleted") { stats.excludedByHoldOrDeletion++; continue; }
          if (qaCheck === "sensitivity") { stats.excludedBySensitivity++; continue; }
          let qaCitBlocked: "ok" | "hold_or_deleted" | "sensitivity" = "ok";
          for (const cit of qa.citations) {
            const citCheck = await checkResourceGovernance("knowledge", undefined, cit.resourceType, cit.resourceId);
            if (citCheck !== "ok") { qaCitBlocked = citCheck; break; }
          }
          if (qaCitBlocked === "hold_or_deleted") { stats.excludedByHoldOrDeletion++; continue; }
          if (qaCitBlocked === "sensitivity") { stats.excludedBySensitivity++; continue; }

          const targetKind: LearningDatasetKind = "cited_qa";
          const rawPayload: LearningSamplePayload = {
            format: "trl_sft",
            messages: [
              { role: "system", content: "Answer using cited organization-wide knowledge passages." },
              { role: "user", content: qa.question },
              { role: "assistant", content: qa.answer },
            ],
            expected: qa.answer,
            metadata: { sourceResourceType: qa.sourceResourceType, sourceResourceId: qa.sourceResourceId, citations: qa.citations },
          };
          const deidentified = deidentifySamplePayload(rawPayload, deidContext);
          builtSamples.push({
            id: randomUUID(), workspace, releaseId, sampleKind: targetKind, sourceApp: "knowledge",
            ...(qa.departmentId ? { sourceDepartmentId: qa.departmentId } : {}),
            captureMode: "content", payload: deidentified.value, placeholders: deidentified.placeholders,
            reviewStatus: "pending", createdAt,
          });
          for (const uid of qaContributors) {
            contributorCounts.set(uid, (contributorCounts.get(uid) ?? 0) + 1);
          }
        }
      }

      // 3. Pull published org-wide templates if `org_style` requested and dataset.apps allows office (or is unfiltered).
      const allowOfficeSource = !dataset.apps.length || dataset.apps.includes("office");
      if (allowOfficeSource && dataset.kinds.includes("org_style") && governance) {
        const templates = await governance.listOrgTemplates(workspace);
        for (const tpl of templates) {
          if (!tpl.preview.trim()) continue;
          if (dataset.periodStart !== undefined && tpl.updatedAt < dataset.periodStart) continue;
          if (dataset.periodEnd !== undefined && tpl.updatedAt > dataset.periodEnd) continue;
          stats.totalCandidates++;
          if (tpl.sourceFileId) {
            const tplCheck = await checkResourceGovernance("office", undefined, "drive.file", tpl.sourceFileId);
            if (tplCheck === "hold_or_deleted") { stats.excludedByHoldOrDeletion++; continue; }
            if (tplCheck === "sensitivity") { stats.excludedBySensitivity++; continue; }
          }
          const rawPayload: LearningSamplePayload = {
            format: "trl_sft",
            messages: [
              { role: "system", content: "Follow the organization's official document template style." },
              { role: "user", content: `Draft a ${tpl.category} ${tpl.kind} titled "${tpl.title}".` },
              { role: "assistant", content: tpl.preview },
            ],
            expected: tpl.preview,
            metadata: { templateId: tpl.id, category: tpl.category, kind: tpl.kind },
          };
          const deidentified = deidentifySamplePayload(rawPayload, deidContext);
          builtSamples.push({
            id: randomUUID(), workspace, releaseId, sampleKind: "org_style", sourceApp: "office",
            captureMode: "content", payload: deidentified.value, placeholders: deidentified.placeholders,
            reviewStatus: "pending", createdAt,
          });
        }
      }

      stats.includedCount = builtSamples.length;
      stats.pendingSamples = builtSamples.length;

      const orgDefault = policies.find((p) => p.scopeType === "organization" && p.scopeId === "" && p.app === "*");
      const release = await repository.atomically(async (store) => {
        const releaseNumber = await store.nextReleaseNumber(workspace, dataset.id);
        const built: LearningRelease = {
          id: releaseId,
          workspace,
          datasetId: dataset.id,
          releaseNumber,
          status: "in_review",
          definitionSnapshot: dataset,
          ...(dataset.periodStart !== undefined ? { periodStart: dataset.periodStart } : {}),
          ...(dataset.periodEnd !== undefined ? { periodEnd: dataset.periodEnd } : {}),
          ontologyVersion: onto.version,
          deidentificationRules: dataset.deidentificationRules,
          consentState: {
            structureCaptureDefault: orgDefault?.structureCapture ?? true,
            contentCaptureEnabledScopes: policies.filter((p) => p.contentCapture).map((p) => ({ scopeType: p.scopeType, scopeId: p.scopeId, app: p.app })),
            optedOutUsersExcluded: optOuts.filter((o) => o.structureOptOut || o.contentOptOut).length,
            erasedUsersExcluded: erasedIds.length,
          },
          stats,
          reviewers: [],
          createdAt,
          createdBy: context.actor.id,
        };
        await store.putRelease(built);
        for (const sample of builtSamples) await store.putSample(sample);
        for (const [userId, sampleCount] of contributorCounts) {
          await store.putContributor({ workspace, releaseId, userId, sampleCount });
        }
        return built;
      });

      await recordAudit(context, "models.learning.release.build", "done", {
        releaseId, datasetId: dataset.id, releaseNumber: release.releaseNumber, ontologyVersion: onto.version, stats,
      });
      await announce(context, "models.learning.release.built", {
        releaseId, datasetId: dataset.id, releaseNumber: release.releaseNumber, includedCount: stats.includedCount, ontologyVersion: onto.version,
      }, releaseId);
      return release;
    }),

    cap<{ datasetId?: string }>({
      ...adminBase, id: "models.learning.release.list", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists dataset releases for the organization or one dataset definition, showing status, ontology version, consent state, build stats, and reviewers.",
      input: { type: "object", additionalProperties: false, properties: { datasetId: { type: "string" } } },
      output: { type: "object", required: ["releases"], properties: { releases: { type: "array", items: releaseSchema } } },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      return { releases: await repository.listReleases(context.workspace, input.datasetId) };
    }),

    cap<{ id: string }>({
      ...adminBase, id: "models.learning.release.get", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning", target: "id" }],
      description: "Reads one dataset release with its full definition snapshot, ontology version, de-identification rules, consent state, build statistics, and reviewer log.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", minLength: 1 } } },
      output: releaseSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const found = await repository.getRelease(context.workspace, input.id);
      if (!found) throw notFound(`There is no dataset release ${input.id}.`);
      return found;
    }),

    cap<{ releaseId: string; reviewStatus?: "pending" | "approved" | "rejected"; sampleKind?: LearningDatasetKind; limit?: number }>({
      ...adminBase, id: "models.learning.sample.list", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning", target: "releaseId" }],
      description: "Lists de-identified review queue samples for a dataset release, filterable by review status (pending, approved, rejected) and sample kind.",
      input: {
        type: "object", required: ["releaseId"], additionalProperties: false,
        properties: {
          releaseId: { type: "string", minLength: 1 },
          reviewStatus: { enum: [...LEARNING_SAMPLE_REVIEW_STATUSES] },
          sampleKind: { enum: [...LEARNING_DATASET_KINDS] },
          limit: { type: "integer", minimum: 1, maximum: 500 },
        },
      },
      output: { type: "object", required: ["samples"], properties: { samples: { type: "array", items: sampleSchema } } },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const release = await repository.getRelease(context.workspace, input.releaseId);
      if (!release) throw notFound(`There is no dataset release ${input.releaseId}.`);
      return { samples: await repository.listSamples(context.workspace, input.releaseId, { reviewStatus: input.reviewStatus, sampleKind: input.sampleKind, limit: input.limit }) };
    }),

    cap<{ releaseId: string; sampleId: string; decision: "approved" | "rejected"; note?: string }>({
      ...adminBase, id: "models.learning.sample.review", kind: "command", effect: "write", idempotent: true,
      requires: { scopes: ["write"] }, acts: [{ act: "approve", resource: "models.learning", target: "releaseId" }],
      description: "Records a human reviewer's approval or rejection for a de-identified sample in a dataset release's review queue, updating release counts and reviewer provenance.",
      input: {
        type: "object", required: ["releaseId", "sampleId", "decision"], additionalProperties: false,
        properties: {
          releaseId: { type: "string", minLength: 1 },
          sampleId: { type: "string", minLength: 1 },
          decision: { enum: ["approved", "rejected"] },
          note: { type: "string", maxLength: 500 },
        },
      },
      output: { type: "object", required: ["sample", "release"], properties: { sample: sampleSchema, release: releaseSchema } },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const workspace = context.workspace;
      const reviewedAt = now();
      const { updatedSample, updatedRelease } = await repository.atomically(async (store) => {
        const release = await store.getRelease(workspace, input.releaseId);
        if (!release) throw notFound(`There is no dataset release ${input.releaseId}.`);
        if (release.status === "exported" || release.status === "superseded") {
          throw new WorkspaceError("conflict", `Cannot modify sample reviews on a release in "${release.status}" state.`);
        }
        const sample = await store.getSample(workspace, input.releaseId, input.sampleId);
        if (!sample) throw notFound(`There is no sample ${input.sampleId} in release ${input.releaseId}.`);

        const nextSample: LearningReleaseSample = {
          ...sample,
          reviewStatus: input.decision,
          reviewedBy: context.actor.id,
          reviewedAt,
          ...(input.note !== undefined ? { reviewNote: input.note } : {}),
        };
        await store.putSample(nextSample);

        const allSamples = await store.listSamples(workspace, input.releaseId, { limit: 10_000 });
        const approvedSamples = allSamples.filter((s) => s.reviewStatus === "approved").length;
        const rejectedSamples = allSamples.filter((s) => s.reviewStatus === "rejected").length;
        const pendingSamples = allSamples.filter((s) => s.reviewStatus === "pending").length;

        const reviewers = release.reviewers.some((r) => r.userId === context.actor.id)
          ? release.reviewers.map((r) => r.userId === context.actor.id ? { ...r, reviewedAt } : r)
          : [...release.reviewers, { userId: context.actor.id, name: context.actor.name, reviewedAt }];

        // Changing sample reviews on an already-approved release reverts it to `in_review` so re-approval is explicit.
        const nextRelease: LearningRelease = {
          ...release,
          status: "in_review",
          approvedAt: undefined,
          reviewers,
          stats: { ...release.stats, approvedSamples, rejectedSamples, pendingSamples },
        };
        await store.putRelease(nextRelease);
        return { updatedSample: nextSample, updatedRelease: nextRelease };
      });
      await recordAudit(context, "models.learning.sample.review", "done", {
        releaseId: input.releaseId, sampleId: input.sampleId, decision: input.decision,
      });
      await announce(context, "models.learning.release.reviewed", {
        releaseId: input.releaseId, sampleId: input.sampleId, decision: input.decision, status: updatedRelease.status,
      }, input.releaseId);
      return { sample: updatedSample, release: updatedRelease };
    }),

    cap<{ id: string }>({
      ...adminBase, id: "models.learning.release.approve", kind: "command", effect: "write", idempotent: true,
      requires: { scopes: ["write"] }, acts: [{ act: "approve", resource: "models.learning", target: "id" }],
      description: "Finalizes a reviewed dataset release as approved for export. Requires at least one human-approved sample in the release review queue.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", minLength: 1 } } },
      output: releaseSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const workspace = context.workspace;
      const { updated, approvedCount } = await repository.atomically(async (store) => {
        const release = await store.getRelease(workspace, input.id);
        if (!release) throw notFound(`There is no dataset release ${input.id}.`);
        if (release.status !== "in_review" && release.status !== "approved") {
          throw new WorkspaceError("conflict", `Release ${release.id} is ${release.status} and cannot be approved.`);
        }
        const [contributors, erasedIds] = await Promise.all([
          store.listContributors(workspace, release.id),
          store.erasedUserIds(workspace),
        ]);
        const erasedSet = new Set(erasedIds);
        if (contributors.some((c) => erasedSet.has(c.userId))) {
          throw new WorkspaceError("conflict", "This release contains samples from a contributor who requested erasure. Build a new release before approving or exporting.");
        }
        const samples = await store.listSamples(workspace, release.id, { limit: 10_000 });
        const approvedCount = samples.filter((s) => s.reviewStatus === "approved").length;
        if (approvedCount === 0) {
          throw new WorkspaceError("conflict", "Approve at least one sample in the human review queue before approving the release for export.");
        }
        const approvedAt = release.approvedAt ?? now();
        const reviewers = release.reviewers.some((r) => r.userId === context.actor.id)
          ? release.reviewers
          : [...release.reviewers, { userId: context.actor.id, name: context.actor.name, reviewedAt: approvedAt }];
        const next: LearningRelease = {
          ...release,
          status: "approved",
          approvedAt,
          reviewers,
          stats: {
            ...release.stats,
            approvedSamples: approvedCount,
            rejectedSamples: samples.filter((s) => s.reviewStatus === "rejected").length,
            pendingSamples: samples.filter((s) => s.reviewStatus === "pending").length,
          },
        };
        await store.putRelease(next);
        return { updated: next, approvedCount };
      });
      await recordAudit(context, "models.learning.release.approve", "done", { releaseId: updated.id, approvedCount });
      await announce(context, "models.learning.release.reviewed", { releaseId: updated.id, status: "approved" }, updated.id);
      return updated;
    }),

    // ---- 5. Queued Export Packaging & Delivery ----
    cap<{
      releaseId: string; target: LearningExportTarget; format?: LearningExportFormat;
      prefix?: string; bucket?: string; endpoint?: string; region?: string;
      repoId?: string; hubUrl?: string; token?: string; connectionId?: string; uploadPath?: string;
    }>({
      ...adminBase, id: "models.learning.export.create", kind: "command", effect: "external", idempotent: false, openWorld: true,
      requires: { scopes: ["write"] }, acts: [{ act: "export", resource: "models.learning", target: "releaseId", reaches: ["outside"] }],
      description: "Enqueues a learning dataset export job producing TRL JSONL or OpenAI DPO data files, Croissant-RAI JSON-LD metadata, Hugging Face Dataset Card README.md, and SHA256SUMS.txt, delivered to download, S3, private Hugging Face Hub repo, or provider upload API.",
      input: {
        type: "object", required: ["releaseId", "target"], additionalProperties: false,
        properties: {
          releaseId: { type: "string", minLength: 1 },
          target: { enum: [...LEARNING_EXPORT_TARGETS] },
          format: { enum: [...LEARNING_EXPORT_FORMATS] },
          prefix: { type: "string", maxLength: 256 },
          bucket: { type: "string", maxLength: 128 },
          endpoint: { type: "string", maxLength: 512 },
          region: { type: "string", maxLength: 64 },
          repoId: { type: "string", maxLength: 200 },
          hubUrl: { type: "string", maxLength: 512 },
          token: { type: "string", maxLength: 1000, description: "Optional upload token sealed in SECRETS; never persisted plaintext or returned." },
          connectionId: { type: "string", maxLength: 128 },
          uploadPath: { type: "string", maxLength: 256 },
        },
      },
      output: exportSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const workspace = context.workspace;
      const release = await repository.getRelease(workspace, input.releaseId);
      if (!release) throw notFound(`There is no dataset release ${input.releaseId}.`);
      if (release.status !== "approved" && release.status !== "exported") {
        throw new WorkspaceError("conflict", "A human reviewer must review and approve this release before it can be exported.");
      }
      await assertNoErasedContributors(workspace, release.id);

      // Validate target parameters upfront (including SSRF, traversal, and external-credential checks before enqueuing).
      let cleanBucket: string | undefined;
      let cleanPrefix: string | undefined;
      let cleanEndpoint: string | undefined;
      let cleanRegion: string | undefined;
      if (input.target === "s3") {
        if (input.prefix !== undefined && input.prefix.trim()) {
          cleanPrefix = validateS3Prefix(input.prefix);
        }
        if (input.region !== undefined && input.region.trim()) {
          cleanRegion = validateS3Region(input.region);
        }
        if (input.bucket !== undefined || input.endpoint !== undefined) {
          if (!input.bucket?.trim()) throw invalid("External S3 export requires a valid bucket name.");
          cleanBucket = validateS3Bucket(input.bucket);
          if (input.endpoint?.trim()) {
            const safeEndpoint = await assertSafeUploadUrl(input.endpoint.trim(), testing);
            cleanEndpoint = safeEndpoint.toString().replace(/\/+$/, "");
          }
          const rawToken = input.token?.trim() ?? "";
          const sep = rawToken.indexOf(":");
          if (!rawToken || sep <= 0 || sep === rawToken.length - 1) {
            throw invalid("External S3 bucket or endpoint requires sealed credentials (token formatted as accessKeyId:secretAccessKey).");
          }
        }
      } else if (input.target === "huggingface") {
        const repoId = validateHfRepoId(input.repoId);
        const hubBase = await assertSafeUploadUrl((input.hubUrl?.trim() || "https://huggingface.co").replace(/\/+$/, ""), testing);
        await assertSafeUploadUrl(`${hubBase.origin}${hubBase.pathname.replace(/\/+$/, "")}/api/datasets/${repoId}/commit/main`, testing);
      } else if (input.target === "provider_api") {
        if (!input.connectionId?.trim()) throw invalid("Provider API export requires connectionId.");
        const conn = await modelsRepository.connection(input.connectionId.trim());
        if (!conn || !conn.enabled) throw notFound(`Model connection ${input.connectionId} is unavailable.`);
        const preset = presetOf(conn.preset);
        const baseRaw = (conn.address ?? preset?.address ?? "").replace(/\/+$/, "");
        if (!baseRaw) throw invalid(`Model connection ${conn.name} has no address.`);
        const baseUrl = await assertSafeUploadUrl(baseRaw, testing);
        const uploadUrl = validateUploadPath(input.uploadPath, baseUrl);
        await assertSafeUploadUrl(uploadUrl.toString(), testing);
      }

      const tokenSecretRef = input.token?.trim() ? await secrets.write(input.token.trim()) : undefined;
      const targetConfig: LearningExportTargetConfig = {
        ...(cleanPrefix ? { prefix: cleanPrefix } : {}),
        ...(cleanBucket ? { bucket: cleanBucket } : {}),
        ...(cleanEndpoint ? { endpoint: cleanEndpoint } : {}),
        ...(cleanRegion ? { region: cleanRegion } : {}),
        ...(input.repoId ? { repoId: input.repoId.trim() } : {}),
        ...(input.hubUrl ? { hubUrl: input.hubUrl.trim() } : {}),
        ...(input.connectionId ? { connectionId: input.connectionId.trim() } : {}),
        ...(input.uploadPath ? { uploadPath: input.uploadPath.trim() } : {}),
        ...(tokenSecretRef ? { tokenSecretRef } : {}),
      };

      const exportId = randomUUID();
      const job: LearningExportJob = {
        id: exportId,
        workspace,
        releaseId: release.id,
        target: input.target,
        format: input.format ?? "trl_jsonl",
        targetConfig,
        status: "queued",
        createdAt: now(),
        createdBy: context.actor.id,
      };
      await repository.putExport(job);
      await recordAudit(context, "models.learning.export.create", "done", {
        exportId, releaseId: release.id, target: job.target, format: job.format,
      });

      if (runsQueues) {
        const queued = await tasks.enqueue(EXPORT_TASK, { exportId }, context, { priority: "interactive" });
        const withTask = { ...job, taskId: queued.id };
        await repository.putExport(withTask);
        return sanitizeExport(withTask);
      }
      const completed = await runExportJob(exportId, context);
      return sanitizeExport(completed);
    }),

    cap<{ releaseId?: string }>({
      ...adminBase, id: "models.learning.export.list", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists dataset export jobs for the organization or one release, with status, target, format, checksums, delivery location, and download route.",
      input: { type: "object", additionalProperties: false, properties: { releaseId: { type: "string" } } },
      output: { type: "object", required: ["exports"], properties: { exports: { type: "array", items: exportSchema } } },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      return { exports: (await repository.listExports(context.workspace, input.releaseId)).map(sanitizeExport) };
    }),

    cap<{ id: string }>({
      ...adminBase, id: "models.learning.export.get", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning", target: "id" }],
      description: "Reads one dataset export job's status, package checksums, delivery location, download URL, and any failure details.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", minLength: 1 } } },
      output: exportSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const found = await repository.getExport(context.workspace, input.id);
      if (!found) throw notFound(`There is no learning export job ${input.id}.`);
      return sanitizeExport(found);
    }),

    // ---- 6. Erasure audit list ----
    cap<{ userId?: string }>({
      ...adminBase, id: "models.learning.erasure.list", kind: "query", effect: "none", idempotent: true, audited: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists learning data erasure records and administrator notices naming any already-exported dataset releases that contained erased contributors' samples.",
      input: { type: "object", additionalProperties: false, properties: { userId: { type: "string" } } },
      output: { type: "object", required: ["erasures"], properties: { erasures: { type: "array", items: erasureSchema } } },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      return { erasures: await repository.listErasures(context.workspace, input.userId) };
    }),

    // ---- 7. Side-by-side Model Evaluation ----
    cap<{ name: string; releaseId: string; useId: string; candidateModel: LearningModelRef; baselineModel?: LearningModelRef }>({
      ...adminBase, id: "models.learning.evaluation.run", kind: "command", effect: "external", idempotent: false, openWorld: true,
      requires: { scopes: ["write"] }, acts: [{ act: "run_once", resource: "models.learning", target: "releaseId", reaches: ["outside"] }],
      description: "Evaluates a candidate model (behind any registered OpenAI-compatible or provider connection) side-by-side against the current baseline model on a fixed evaluation release, computing pass rates, token-F1 scores, latency, and per-item comparisons.",
      input: {
        type: "object", required: ["name", "releaseId", "useId", "candidateModel"], additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 160 },
          releaseId: { type: "string", minLength: 1 },
          useId: { type: "string", minLength: 1 },
          candidateModel: modelRefSchema,
          baselineModel: modelRefSchema,
        },
      },
      output: evalSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const workspace = context.workspace;
      const release = await repository.getRelease(workspace, input.releaseId);
      if (!release) throw notFound(`There is no dataset release ${input.releaseId}.`);
      if (release.status !== "approved" && release.status !== "exported") {
        throw new WorkspaceError("conflict", "Evaluation requires an approved or exported dataset release.");
      }
      await assertNoErasedContributors(workspace, release.id);
      if (declaredUses && !declaredUses.has(input.useId)) {
        throw notFound(`No module declares the AI use ${input.useId}.`);
      }

      const useSetting = await modelsRepository.use(workspace, input.useId);
      const declaredUse = declaredUses?.get(input.useId);
      let baselineModel = input.baselineModel;
      if (!baselineModel) {
        if (useSetting && !useSetting.followsRole && useSetting.model) {
          baselineModel = useSetting.model;
        } else if (declaredUse && roleModelForUse) {
          baselineModel = (await roleModelForUse(workspace, declaredUse)).model ?? useSetting?.model;
        } else {
          baselineModel = useSetting?.model;
        }
      }
      if (!baselineModel) {
        throw invalid(`No baseline model was specified and use "${input.useId}" has no configured model.`);
      }

      const approved = await repository.listSamples(workspace, release.id, { reviewStatus: "approved", limit: MAX_INLINE_EVAL_SAMPLES + 1 });
      const evalSamples = approved.filter((s) => s.sampleKind === "eval_set");
      const itemsToRun = (evalSamples.length ? evalSamples : approved).slice(0, MAX_INLINE_EVAL_SAMPLES);
      if (!itemsToRun.length) {
        throw new WorkspaceError("conflict", "Evaluation requires at least one approved sample in the release.");
      }

      const invokeEvaluatedModel = async (ref: LearningModelRef, messages: { role: "system" | "user" | "assistant"; content: string }[]): Promise<string> => {
        const signal = AbortSignal.timeout(30_000);
        if (evaluateModel) {
          const ans = await evaluateModel(ref, { use: input.useId, messages, temperature: 0, priority: "batch", signal }, context);
          return ans.text;
        }
        const connection = await modelsRepository.connection(ref.connection);
        if (!connection || !connection.enabled) throw notFound(`Model connection ${ref.connection} is not enabled.`);
        const offered = (await modelsRepository.models(ref.connection)).find((m) => m.model === ref.model && m.enabled);
        if (!offered) throw notFound(`Connection ${ref.connection} does not offer enabled model ${ref.model}.`);
        const preset = presetOf(connection.preset);
        const address = connection.address ?? preset?.address;
        if (!preset || !address) throw invalid(`Connection ${connection.name} has no address.`);
        const key = connection.keyRef ? await secrets.read(connection.keyRef) : undefined;
        if (connection.limits.route && !options.network) throw invalid("The model network route is unavailable.");
        const provider = providerFor({ transport: await options.network?.transport(connection, address), preset: preset.id, family: preset.family, address, ...(key ? { key } : {}) });
        const ans = await provider.generate(ref.model, { messages, temperature: 0 }, signal);
        return ans.text;
      };

      const evalId = randomUUID();
      const createdAt = now();
      const baseRecord: ModelEvaluationRecord = {
        id: evalId,
        workspace,
        name: input.name.trim(),
        releaseId: release.id,
        useId: input.useId,
        baselineModel,
        candidateModel: input.candidateModel,
        status: "running",
        createdAt,
        createdBy: context.actor.id,
      };
      await repository.putEvaluation(baseRecord);

      const items: ModelEvaluationItem[] = [];

      try {
        for (const sample of itemsToRun) {
          let messages: TrlMessage[];
          let promptText: string;
          let expected: string;
          if (sample.payload.format === "trl_dpo") {
            messages = sample.payload.prompt;
            promptText = sample.payload.prompt.map((m) => m.content).join("\n");
            expected = sample.payload.chosen.map((m) => m.content).join("\n");
          } else {
            const nonFinal = sample.payload.messages.slice(0, -1);
            messages = nonFinal.length ? nonFinal : sample.payload.messages;
            promptText = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n") || messages[0]?.content || "";
            expected = sample.payload.expected ?? sample.payload.messages.at(-1)?.content ?? "";
          }

          const askMessages = messages.map((m) => ({
            role: (m.role === "tool" ? "user" : m.role) as "system" | "user" | "assistant",
            content: m.content,
          }));

          const t0 = performance.now();
          const baseText = await invokeEvaluatedModel(baselineModel, askMessages);
          const baselineLatencyMs = Math.max(1, Math.round(performance.now() - t0));

          const t1 = performance.now();
          const candText = await invokeEvaluatedModel(input.candidateModel, askMessages);
          const candidateLatencyMs = Math.max(1, Math.round(performance.now() - t1));

          const baselineScore = tokenF1Score(baseText, expected);
          const candidateScore = tokenF1Score(candText, expected);
          const winner: ModelEvaluationItem["winner"] = candidateScore > baselineScore ? "candidate" : baselineScore > candidateScore ? "baseline" : "tie";

          items.push({
            sampleId: sample.id,
            sampleKind: sample.sampleKind,
            prompt: promptText,
            expected,
            baselineOutput: baseText,
            candidateOutput: candText,
            baselineScore,
            candidateScore,
            baselineLatencyMs,
            candidateLatencyMs,
            winner,
          });
        }

        const total = items.length;
        const avg = (vals: number[]) => Math.round((vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length)) * 1000) / 1000;
        const metrics: ModelEvaluationMetrics = {
          totalItems: total,
          baselinePassRate: avg(items.map((i) => i.baselineScore >= 0.5 ? 1 : 0)),
          candidatePassRate: avg(items.map((i) => i.candidateScore >= 0.5 ? 1 : 0)),
          baselineAvgScore: avg(items.map((i) => i.baselineScore)),
          candidateAvgScore: avg(items.map((i) => i.candidateScore)),
          baselineAvgLatencyMs: Math.round(avg(items.map((i) => i.baselineLatencyMs))),
          candidateAvgLatencyMs: Math.round(avg(items.map((i) => i.candidateLatencyMs))),
          candidateWins: items.filter((i) => i.winner === "candidate").length,
          baselineWins: items.filter((i) => i.winner === "baseline").length,
          ties: items.filter((i) => i.winner === "tie").length,
        };

        const done: ModelEvaluationRecord = { ...baseRecord, status: "completed", metrics, items, completedAt: now() };
        await repository.putEvaluation(done);
        await recordAudit(context, "models.learning.evaluation.run", "done", {
          evaluationId: done.id, releaseId: release.id, useId: input.useId, metrics,
        });
        await announce(context, "models.learning.evaluation.completed", {
          evaluationId: done.id, releaseId: release.id, useId: input.useId, status: "completed",
        }, done.id);
        return done;
      } catch (error) {
        const sanitized = error instanceof WorkspaceError ? error.message : failureOf(error).message;
        const failed: ModelEvaluationRecord = { ...baseRecord, status: "failed", error: sanitized, completedAt: now() };
        await repository.putEvaluation(failed);
        await recordAudit(context, "models.learning.evaluation.run", "internal", { evaluationId: failed.id, error: sanitized });
        await announce(context, "models.learning.evaluation.completed", {
          evaluationId: failed.id, releaseId: release.id, useId: input.useId, status: "failed",
        }, failed.id);
        throw error instanceof WorkspaceError ? error : new WorkspaceError("unavailable", sanitized);
      }
    }),

    cap<{ useId?: string }>({
      ...adminBase, id: "models.learning.evaluation.list", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists side-by-side model evaluation runs for the organization, optionally filtered by AI use ID.",
      input: { type: "object", additionalProperties: false, properties: { useId: { type: "string" } } },
      output: { type: "object", required: ["evaluations"], properties: { evaluations: { type: "array", items: evalSchema } } },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      return { evaluations: await repository.listEvaluations(context.workspace, input.useId) };
    }),

    cap<{ id: string }>({
      ...adminBase, id: "models.learning.evaluation.get", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning", target: "id" }],
      description: "Reads one side-by-side model evaluation run with full aggregate metrics and per-sample output comparisons.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", minLength: 1 } } },
      output: evalSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const found = await repository.getEvaluation(context.workspace, input.id);
      if (!found) throw notFound(`There is no model evaluation ${input.id}.`);
      return found;
    }),

    // ---- 8. Gradual Rollout per Use & Department + Instant Rollback ----
    cap<{ useId: string; departmentId?: string; candidateModel: LearningModelRef; baselineModel?: LearningModelRef; evaluationId?: string; percentage: number }>({
      ...adminBase, id: "models.learning.rollout.create", kind: "command", effect: "write", idempotent: false,
      requires: { scopes: ["write"] }, acts: [{ act: "set_policy", resource: "models.learning" }],
      description: "Creates an active gradual model rollout rule routing a configured percentage (0-100) of calls for one AI use across the organization or a specific department to a candidate model.",
      input: {
        type: "object", required: ["useId", "candidateModel", "percentage"], additionalProperties: false,
        properties: {
          useId: { type: "string", minLength: 1 },
          departmentId: { type: "string", minLength: 1 },
          candidateModel: modelRefSchema,
          baselineModel: modelRefSchema,
          evaluationId: { type: "string", minLength: 1 },
          percentage: { type: "integer", minimum: 0, maximum: 100 },
        },
      },
      output: rolloutSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const workspace = context.workspace;
      if (declaredUses && !declaredUses.has(input.useId)) {
        throw notFound(`No module declares the AI use ${input.useId}.`);
      }
      if (input.departmentId && memberships?.departmentExists && !(await memberships.departmentExists(workspace, input.departmentId))) {
        throw notFound(`There is no active department ${input.departmentId} in this organization.`);
      }
      const candConn = await modelsRepository.connection(input.candidateModel.connection);
      if (!candConn || !candConn.enabled) throw notFound(`Candidate model connection ${input.candidateModel.connection} is not enabled.`);
      const candOffered = (await modelsRepository.models(input.candidateModel.connection)).find((m) => m.model === input.candidateModel.model && m.enabled);
      if (!candOffered) throw notFound(`Candidate model ${input.candidateModel.connection}/${input.candidateModel.model} is not offered or enabled.`);

      const useSetting = await modelsRepository.use(workspace, input.useId);
      const explicitBaseline = input.baselineModel;
      const baselineModel = explicitBaseline ?? useSetting?.model ?? input.candidateModel;
      if (explicitBaseline) {
        const baseConn = await modelsRepository.connection(explicitBaseline.connection);
        if (!baseConn || !baseConn.enabled) throw notFound(`Baseline model connection ${explicitBaseline.connection} is not enabled.`);
        const baseOffered = (await modelsRepository.models(explicitBaseline.connection)).find((m) => m.model === explicitBaseline.model && m.enabled);
        if (!baseOffered) throw notFound(`Baseline model ${explicitBaseline.connection}/${explicitBaseline.model} is not offered or enabled.`);
      }

      const ts = now();
      const rollout = await repository.atomically(async (store) => {
        // Supersede any existing active rollout for the same (useId, departmentId) atomically.
        const existingActive = await store.listRollouts(workspace, { useId: input.useId, status: "active" });
        for (const prev of existingActive) {
          if ((prev.departmentId ?? "") === (input.departmentId ?? "")) {
            await store.putRollout({ ...prev, status: "rolled_back", rolledBackAt: ts, rolledBackBy: context.actor.id, updatedAt: ts, updatedBy: context.actor.id, version: prev.version + 1 });
          }
        }
        const created: ModelRolloutRule = {
          id: randomUUID(),
          workspace,
          useId: input.useId,
          ...(input.departmentId ? { departmentId: input.departmentId } : {}),
          baselineModel,
          candidateModel: input.candidateModel,
          ...(input.evaluationId ? { evaluationId: input.evaluationId } : {}),
          percentage: input.percentage,
          status: "active",
          version: 1,
          createdAt: ts,
          createdBy: context.actor.id,
          updatedAt: ts,
          updatedBy: context.actor.id,
        };
        await store.putRollout(created);
        return created;
      });
      await recordAudit(context, "models.learning.rollout.create", "done", {
        rolloutId: rollout.id, useId: rollout.useId, departmentId: rollout.departmentId ?? null, percentage: rollout.percentage, candidateModel: rollout.candidateModel,
      });
      await announce(context, "models.learning.rollout.changed", {
        rolloutId: rollout.id, useId: rollout.useId, ...(rollout.departmentId ? { departmentId: rollout.departmentId } : {}), status: rollout.status, percentage: rollout.percentage,
      }, rollout.id);
      return rollout;
    }),

    cap<{ id: string; percentage: number }>({
      ...adminBase, id: "models.learning.rollout.update", kind: "command", effect: "write", idempotent: true,
      requires: { scopes: ["write"] }, acts: [{ act: "set_policy", resource: "models.learning", target: "id" }],
      description: "Adjusts the traffic rollout percentage (0-100) for an active gradual model rollout rule.",
      input: {
        type: "object", required: ["id", "percentage"], additionalProperties: false,
        properties: { id: { type: "string", minLength: 1 }, percentage: { type: "integer", minimum: 0, maximum: 100 } },
      },
      output: rolloutSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const existing = await repository.getRollout(context.workspace, input.id);
      if (!existing) throw notFound(`There is no rollout rule ${input.id}.`);
      if (existing.status !== "active") throw new WorkspaceError("conflict", "Cannot adjust percentage of a rolled-back rollout.");
      const updated: ModelRolloutRule = {
        ...existing,
        percentage: input.percentage,
        version: existing.version + 1,
        updatedAt: now(),
        updatedBy: context.actor.id,
      };
      await repository.putRollout(updated);
      await recordAudit(context, "models.learning.rollout.update", "done", { rolloutId: updated.id, percentage: updated.percentage });
      await announce(context, "models.learning.rollout.changed", {
        rolloutId: updated.id, useId: updated.useId, ...(updated.departmentId ? { departmentId: updated.departmentId } : {}), status: updated.status, percentage: updated.percentage,
      }, updated.id);
      return updated;
    }),

    cap<{ id: string }>({
      ...adminBase, id: "models.learning.rollout.rollback", kind: "command", effect: "write", idempotent: true,
      requires: { scopes: ["write"] }, acts: [{ act: "restore", resource: "models.learning", target: "id" }],
      description: "Immediately rolls back an active model rollout rule so calls for that use and department revert to the baseline model.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", minLength: 1 } } },
      output: rolloutSchema,
    }, async (input, context) => {
      await requireLearningAdmin(context);
      const existing = await repository.getRollout(context.workspace, input.id);
      if (!existing) throw notFound(`There is no rollout rule ${input.id}.`);
      const ts = now();
      const updated: ModelRolloutRule = {
        ...existing,
        status: "rolled_back",
        percentage: 0,
        version: existing.version + 1,
        updatedAt: ts,
        updatedBy: context.actor.id,
        rolledBackAt: ts,
        rolledBackBy: context.actor.id,
      };
      await repository.putRollout(updated);
      await recordAudit(context, "models.learning.rollout.rollback", "done", {
        rolloutId: updated.id, useId: updated.useId, departmentId: updated.departmentId ?? null,
      });
      await announce(context, "models.learning.rollout.changed", {
        rolloutId: updated.id, useId: updated.useId, ...(updated.departmentId ? { departmentId: updated.departmentId } : {}), status: "rolled_back", percentage: 0,
      }, updated.id);
      return updated;
    }),

    cap<{ useId?: string; status?: "active" | "rolled_back" }>({
      ...adminBase, id: "models.learning.rollout.list", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists model rollout rules for the organization, optionally filtered by AI use ID or rollout status (active or rolled_back).",
      input: {
        type: "object", additionalProperties: false,
        properties: { useId: { type: "string" }, status: { enum: [...LEARNING_ROLLOUT_STATUSES] } },
      },
      output: { type: "object", required: ["rollouts"], properties: { rollouts: { type: "array", items: rolloutSchema } } },
    }, async (input, context) => {
      await requireLearningAdmin(context);
      return { rollouts: await repository.listRollouts(context.workspace, input) };
    }),

    cap<{
      departmentId?: string;
      includeDescendants?: boolean;
      groupId?: string;
      role?: "all" | "admins" | "members";
      app?: string;
      from?: number;
      to?: number;
      byDepartment?: boolean;
    }>({
      ...adminBase, id: "models.learning.stats", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "models.learning" }],
      description: "Returns aggregate learning capture statistics across the organization or a filtered cohort (department, group, role, app, date range) and optional per-department breakdown. Enforces organization.privacy.minimumGroupSize (Part S.1): any cohort or department with fewer people than the threshold is suppressed with no rates, counts, or raw rows returned.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          departmentId: { type: "string", minLength: 1, description: "Optional department id filter." },
          includeDescendants: { type: "boolean", description: "Include descendant departments when filtering by departmentId (default true)." },
          groupId: { type: "string", minLength: 1, description: "Optional group id filter." },
          role: { enum: ["all", "admins", "members"], description: "Optional workspace role filter (all, admins, members)." },
          app: { type: "string", minLength: 1, description: "Optional workspace app filter (e.g. drive, mail, chat)." },
          from: { type: "number", description: "Optional start timestamp in epoch ms." },
          to: { type: "number", description: "Optional end timestamp in epoch ms." },
          byDepartment: { type: "boolean", description: "When true, include per-department breakdown with S.1 minimum group size applied per department." },
        },
      },
      output: {
        type: "object", additionalProperties: false,
        required: ["workspace", "headcount", "suppressed", "minimumGroupSize"],
        properties: {
          workspace: { type: "string" },
          headcount: { type: "integer", minimum: 0 },
          suppressed: { type: "boolean" },
          minimumGroupSize: { type: "integer", minimum: 1 },
          message: { type: "string" },
          cohort: {
            type: "object", additionalProperties: false,
            properties: {
              departmentId: { type: "string" },
              includeDescendants: { type: "boolean" },
              groupId: { type: "string" },
              role: { enum: ["all", "admins", "members"] },
              app: { type: "string" },
            },
          },
          totalCaptures: { type: "integer", minimum: 0 },
          structureOnlyCaptures: { type: "integer", minimum: 0 },
          contentCaptures: { type: "integer", minimum: 0 },
          activeContributors: { type: "integer", minimum: 0 },
          acceptanceRate: { type: "number", minimum: 0, maximum: 1 },
          editRate: { type: "number", minimum: 0, maximum: 1 },
          rejectionRate: { type: "number", minimum: 0, maximum: 1 },
          retryRate: { type: "number", minimum: 0, maximum: 1 },
          outcomes: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
          byApp: {
            type: "array",
            items: {
              type: "object", additionalProperties: false,
              required: ["app", "captures", "activeContributors"],
              properties: {
                app: { type: "string" },
                captures: { type: "integer", minimum: 0 },
                activeContributors: { type: "integer", minimum: 0 },
              },
            },
          },
          byDepartment: {
            type: "array",
            items: {
              type: "object", additionalProperties: false,
              required: ["departmentId", "departmentName", "headcount", "suppressed", "minimumGroupSize"],
              properties: {
                departmentId: { type: "string" },
                departmentName: { type: "string" },
                headcount: { type: "integer", minimum: 0 },
                suppressed: { type: "boolean" },
                minimumGroupSize: { type: "integer", minimum: 1 },
                message: { type: "string" },
                totalCaptures: { type: "integer", minimum: 0 },
                structureOnlyCaptures: { type: "integer", minimum: 0 },
                contentCaptures: { type: "integer", minimum: 0 },
                activeContributors: { type: "integer", minimum: 0 },
                acceptanceRate: { type: "number", minimum: 0, maximum: 1 },
                editRate: { type: "number", minimum: 0, maximum: 1 },
                rejectionRate: { type: "number", minimum: 0, maximum: 1 },
              },
            },
          },
        },
      },
    }, async (input, context) => {
      if (!(await hasLearningAdmin(context))) {
        throw forbidden("Only an organization administrator with models.learning.manage can read aggregate learning statistics.");
      }
      const departmentId = input.departmentId?.trim() || undefined;
      const includeDescendants = departmentId ? (input.includeDescendants ?? true) : undefined;
      const groupId = input.groupId?.trim() || undefined;
      const roleFilter = input.role && input.role !== "all" ? input.role : undefined;
      const appFilter = input.app?.trim() || undefined;

      const allMembers = memberships?.listMembersForReview
        ? await memberships.listMembersForReview(context.workspace)
        : [];
      const activeMembers = allMembers.filter((m) => m.state === "active" && m.role !== "guest");
      let pool = new Set<string>(
        activeMembers.length > 0
          ? activeMembers.map((m) => m.userId)
          : (await memberships?.memberIds?.(context.workspace) ?? []),
      );
      if (departmentId) {
        if (memberships?.departmentExists && !(await memberships.departmentExists(context.workspace, departmentId))) {
          throw notFound(`Department "${departmentId}" does not exist or is archived.`);
        }
        const deptUsers = new Set(await memberships?.departmentMemberUserIds?.(context.workspace, departmentId, includeDescendants) ?? []);
        pool = new Set([...pool].filter((id) => deptUsers.has(id)));
      }
      if (groupId) {
        if (memberships?.groupExists && !(await memberships.groupExists(context.workspace, groupId))) {
          throw notFound(`Group "${groupId}" does not exist in this organization.`);
        }
        const groupUsers = new Set(await memberships?.groupMemberUsers?.(context.workspace, groupId) ?? []);
        pool = new Set([...pool].filter((id) => groupUsers.has(id)));
      }
      if (roleFilter) {
        const roleByUser = new Map(activeMembers.map((m) => [m.userId, m.role]));
        pool = new Set([...pool].filter((id) => {
          const r = roleByUser.get(id);
          const isAdmin = r === "owner" || r === "admin";
          return roleFilter === "admins" ? isAdmin : !isAdmin;
        }));
      }

      const minSize = await getMinimumGroupSize(minimumGroupSize?.(), context.workspace);
      const capturesAll = await repository.listCaptures(context.workspace, {
        ...(appFilter ? { app: appFilter } : {}),
        ...(input.from !== undefined ? { from: input.from } : {}),
        ...(input.to !== undefined ? { to: input.to } : {}),
        limit: 10_000,
      });

      const summarize = (list: readonly LearningCapture[]) => {
        let structureOnlyCaptures = 0;
        let contentCaptures = 0;
        const contributors = new Set<string>();
        const outcomes: Record<string, number> = {};
        const appBuckets = new Map<string, { captures: number; contributors: Set<string> }>();
        for (const capItem of list) {
          if (capItem.captureMode === "content") contentCaptures++;
          else structureOnlyCaptures++;
          if (capItem.userId) contributors.add(capItem.userId);
          outcomes[capItem.outcome] = (outcomes[capItem.outcome] ?? 0) + 1;
          let appEntry = appBuckets.get(capItem.app);
          if (!appEntry) {
            appEntry = { captures: 0, contributors: new Set() };
            appBuckets.set(capItem.app, appEntry);
          }
          appEntry.captures++;
          if (capItem.userId) appEntry.contributors.add(capItem.userId);
        }
        const total = list.length;
        const rate = (n: number) => total > 0 ? Math.round((n / total) * 10_000) / 10_000 : 0;
        const accepted = (outcomes.accepted ?? 0) + (outcomes.approved ?? 0);
        const edited = outcomes.edited ?? 0;
        const rejected = (outcomes.rejected ?? 0) + (outcomes.declined ?? 0) + (outcomes.undone ?? 0);
        const retried = outcomes.retried ?? 0;
        const byApp = [...appBuckets.entries()]
          .map(([app, stats]) => ({ app, captures: stats.captures, activeContributors: stats.contributors.size }))
          .sort((a, b) => b.captures - a.captures || a.app.localeCompare(b.app));
        return {
          totalCaptures: total,
          structureOnlyCaptures,
          contentCaptures,
          activeContributors: contributors.size,
          acceptanceRate: rate(accepted),
          editRate: rate(edited),
          rejectionRate: rate(rejected),
          retryRate: rate(retried),
          outcomes,
          byApp,
        };
      };

      const cohort = (departmentId || groupId || roleFilter || appFilter)
        ? {
            ...(departmentId ? { departmentId, includeDescendants } : {}),
            ...(groupId ? { groupId } : {}),
            ...(roleFilter ? { role: roleFilter } : {}),
            ...(appFilter ? { app: appFilter } : {}),
          }
        : undefined;

      const allDepts = memberships?.listDepartments ? await memberships.listDepartments(context.workspace) : [];
      const matchingDeptIds = new Set<string>();
      if (departmentId) {
        matchingDeptIds.add(departmentId);
        if (includeDescendants !== false) {
          const targetDept = allDepts.find((d) => d.id === departmentId);
          if (targetDept) {
            const prefix = `${targetDept.displayPath}/`;
            for (const d of allDepts) {
              if (d.id === departmentId || d.displayPath.startsWith(prefix)) matchingDeptIds.add(d.id);
            }
          }
        }
      }

      let byDepartment: Record<string, unknown>[] | undefined;
      if (input.byDepartment && allDepts.length > 0) {
        const sortedDepts = [...allDepts].sort((a, b) => (a.displayPath || a.name).localeCompare(b.displayPath || b.name));
        type DeptStatRow = {
          departmentId: string;
          departmentName: string;
          headcount: number;
          suppressed: boolean;
          minimumGroupSize: number;
          message?: string;
          totalCaptures?: number;
          structureOnlyCaptures?: number;
          contentCaptures?: number;
          activeContributors?: number;
          acceptanceRate?: number;
          editRate?: number;
          rejectionRate?: number;
        };
        const rawEntries: { row: DeptStatRow; userIds: Set<string>; suppress: () => DeptStatRow }[] = [];
        for (const dept of sortedDepts) {
          const deptUsersRaw = await memberships?.departmentMemberUserIds?.(context.workspace, dept.id, input.includeDescendants ?? true) ?? [];
          const deptUserSet = new Set(deptUsersRaw.filter((u) => pool.has(u)));
          const deptScopeIds = new Set<string>([dept.id]);
          if (input.includeDescendants !== false) {
            const prefix = `${dept.displayPath}/`;
            for (const other of allDepts) {
              if (other.displayPath.startsWith(prefix)) deptScopeIds.add(other.id);
            }
          }
          const deptCaptures = capturesAll.filter((c) => (
            c.userId
              ? deptUserSet.has(c.userId)
              : (!groupId && !roleFilter && Boolean(c.departmentId && deptScopeIds.has(c.departmentId)))
          ));
          const stats = summarize(deptCaptures);
          const deptName = dept.displayPath || dept.name;
          const gated = suppressSmallGroup(deptUserSet.size, minSize, {
            totalCaptures: stats.totalCaptures,
            structureOnlyCaptures: stats.structureOnlyCaptures,
            contentCaptures: stats.contentCaptures,
            activeContributors: stats.activeContributors,
            acceptanceRate: stats.acceptanceRate,
            editRate: stats.editRate,
            rejectionRate: stats.rejectionRate,
          });
          rawEntries.push({
            row: { departmentId: dept.id, departmentName: deptName, ...gated },
            userIds: deptUserSet,
            suppress: () => ({
              departmentId: dept.id,
              departmentName: deptName,
              headcount: deptUserSet.size,
              suppressed: true,
              minimumGroupSize: minSize,
              message: smallGroupMessage(minSize),
            }),
          });
        }
        byDepartment = applyComplementarySuppression(pool, minSize, rawEntries);
      }

      const poolCaptures = capturesAll.filter((c) => {
        if (c.userId) return pool.has(c.userId);
        // Never leak unattributed captures into group- or role-filtered cohorts; match department when filtered by department.
        if (groupId || roleFilter) return false;
        if (departmentId) return Boolean(c.departmentId && matchingDeptIds.has(c.departmentId));
        return true;
      });
      const overallStats = summarize(poolCaptures);
      const gatedOverall = suppressSmallGroup(pool.size, minSize, overallStats);
      return {
        workspace: context.workspace,
        ...(cohort ? { cohort } : {}),
        ...gatedOverall,
        ...(byDepartment ? { byDepartment } : {}),
      };
    }),
    ...createDecisionTraceDatasetCapabilities({
      learningRepository: repository,
      modelsRepository,
      decisionTraceExport: options.decisionTraceExport,
      memberships,
      ontology,
      requireLearningAdmin,
      now,
    }),
  ];

  function serve(serverContext: ServerContext) {
    serverContext.app.get<{ Params: { id: string } }>("/workspace-api/models/learning/exports/:id/download", {
      preHandler: serverContext.allow("read"),
      schema: {
        summary: "Download a completed learning dataset package ZIP archive (TRL/OpenAI JSONL + Croissant-RAI + README + SHA256SUMS)",
        tags: ["models"],
        params: { type: "object", required: ["id"], properties: { id: { type: "string", pattern: ID_SAFE.source } } },
      },
    }, async (request, reply) => {
      const principal = request.principal;
      const workspace = principal?.workspace?.id;
      if (!principal || !workspace) {
        return reply.code(401).send({ code: "unauthenticated", message: "Sign in to download a learning dataset package." });
      }
      if (principal.kind !== "person" || principal.via) {
        return reply.code(403).send({ code: "forbidden", message: "Learning dataset packages can only be downloaded by a signed-in administrator in person." });
      }
      const execContext = contextFor(principal, "http", request.id);
      if (agentCall(execContext)) {
        return reply.code(403).send({ code: "forbidden", message: "Learning dataset packages can only be downloaded by a signed-in administrator in person." });
      }
      if (!await hasLearningAdmin(execContext)) {
        return reply.code(403).send({ code: "forbidden", message: "Only an organization administrator can download learning dataset packages." });
      }
      if (featureSuites && !(await featureSuites.isEnabled(workspace, "ai.operations"))) {
        return reply.code(403).send({ code: "not_enabled", message: suiteDisabledReason("ai.operations") });
      }
      if (!blobs) {
        return reply.code(503).send({ code: "not_configured", message: "Export blob storage is not configured." });
      }
      const { id } = request.params;
      const found = await repository.getExport(workspace, id);
      if (!found || found.status !== "completed" || !found.archiveKey) {
        return reply.code(404).send({ code: "not_found", message: "No completed learning dataset export package was found." });
      }
      const area = blobs.area(EXPORT_AREA);
      const stored = await area.stat(found.archiveKey);
      if (!stored) {
        return reply.code(404).send({ code: "not_found", message: "The exported package archive is no longer present in storage." });
      }
      const written = audit.add({
        id: randomUUID(),
        workspace,
        at: now(),
        actor: execContext.actor,
        channel: execContext.channel,
        capability: "models.learning.export.download",
        outcome: "done",
        requestId: execContext.requestId,
        ...(execContext.correlationId ? { correlationId: execContext.correlationId } : {}),
        operation: {
          service: "models",
          resource: { workspace, type: "models.learning", id },
        },
      });
      if (recordedFirst(execContext)) {
        try {
          await written;
        } catch {
          return reply.code(503).send(new Unrecorded().toBody());
        }
      } else {
        await written.catch(() => undefined);
      }
      return reply
        .type("application/zip")
        .header("Content-Length", stored.size)
        .header("Content-Disposition", `attachment; filename="open-workspace-learning-${id}.zip"`)
        .header("ETag", `"${found.archiveSha256 ?? stored.key}"`)
        .header("Cache-Control", "private, no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .send(await area.read(found.archiveKey));
    });
  }

  return { capturePort, resolveRollout, capabilities, serve };
}
