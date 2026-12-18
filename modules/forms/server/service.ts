import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  baseFieldTypeForQuestion,
  computeFormSummary,
  defaultPostSubmit,
  defaultPublishing,
  defaultQuizConfig,
  defaultTheme,
  evaluateFormPath,
  evaluateSignInRequirement,
  FORM_KIND,
  FORM_RESPONSE_RESOURCE_TYPE,
  formEvents,
  formatAnswerForSheet,
  neutralizeSpreadsheetFormula,
  formatAnswerForTable,
  formTemplates,
  gradeQuizResponse,
  localizeStarter,
  questionTypesForField,
  sanitizeResponseForRespondent,
  templateById,
  validateAllReachableAnswers,
  validateFormStructure,
  type EffectiveFormsPolicy,
  type FileUploadAnswerItem,
  type FormAnswers,
  type FormAudience,
  type FormDefinition,
  type FormPostSubmit,
  type FormPublishing,
  type FormQuestion,
  type FormQuizConfig,
  type FormResponseSummary,
  type FormResponseView,
  type FormSection,
  type FormTheme,
  type ManualQuestionGrade,
  type PublicChallengePayload,
  type PublicChallengeSubmission,
  type RespondentFormView,
} from "@open-workspace/forms-contracts";
import type { Sealer } from "@open-workspace/server-core/config/sealer";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { FileLabelsPort } from "@open-workspace/server-core/data-sync";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { detectEicarSignature, type MalwareScanner } from "@open-workspace/server-core/malware";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModelService } from "@open-workspace/server-core/models";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { DesiredBaseField, OfficeFormsPort } from "@open-workspace/server-core/office-tables";
import type { OrganizationRolesPort } from "@open-workspace/server-core/org-roles";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import type { AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import type { FileAiDisclosureSummary } from "@open-workspace/core/ai-disclosure";
import { agentCall } from "@open-workspace/server-core/agents";
import { starterDefaults } from "./starters.ts";
import { draftFormWithModel, suggestOptionsWithModel, suggestQuestionsWithModel, summarizeResponsesWithModel } from "./ai.ts";
import { FormsPublicRateLimiter, generateLocalChallenge, hashClientIp, verifyChallengeToken } from "./challenge.ts";
import type { FormsRepository, StoredForm, StoredFormResponse } from "./repository.ts";

/*
 * Forms domain service (BP56 C.1–C.5):
 * Implements 1:1 smart table binding, linked spreadsheet sync, 4-audience strict access separation,
 * anonymous internal HMAC-SHA256 deduplication, mandatory sign-in rules, BP30 sensitivity label checks,
 * trusted-proxy rate limits + local challenges, file upload scanning into owner Drive folders,
 * quiz auto/manual grading + Bases record edit locks, notifications, AI drafting/summarizing, and outbox events.
 */

export interface FormsServiceOptions {
  repository: FormsRepository;
  documents: Documents;
  officeForms: OfficeFormsPort;
  configuration: ConfigurationService;
  events?: Events;
  memberships?: Memberships;
  orgRoles?: () => OrganizationRolesPort | undefined;
  fileLabels?: FileLabelsPort;
  notifications?: Notifications;
  models?: ModelService;
  malwareScanner?: MalwareScanner;
  retention?: () => RetentionPort | undefined;
  aiDisclosure?: () => AiDisclosurePort | undefined;
  sealer: Sealer;
  signingKey: () => Buffer;
  now?: () => number;
}

const RATE_WINDOW_MS = 60_000;
// Pre-lookup IP protection for unauthenticated public form routes (BP64 Step S.3):
// - Ceiling of 1,000 req/min/IP matches the max configurable `forms.public.rateLimitPerIpPerMinute`
//   so legitimate high-density NATs (classrooms, offices) are never silently capped below admin policy.
// - Separate invalid/unavailable-token miss limit of 120 misses/min/IP blocks enumeration floods before DB lookups.
const PUBLIC_LOOKUP_IP_CEILING_PER_MINUTE = 1_000;
const PUBLIC_MISS_IP_LIMIT_PER_MINUTE = 120;
const MAX_UPLOAD_HARD_CAP = 100 * 1024 * 1024;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const ACTIVE_CONTENT_MEDIA_TYPES = new Set([
  "text/html",
  "image/svg+xml",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/ecmascript",
  "application/ecmascript",
  "text/xml",
  "application/xml",
  "application/x-shockwave-flash",
]);
const INVALID_FILENAME_CHAR_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;

function anonymizedContext(context: ExecutionContext): ExecutionContext {
  return {
    workspace: context.workspace,
    actor: { id: "anonymous-respondent", name: "Anonymous", kind: "system" },
    scopes: context.scopes,
    channel: context.channel,
    requestId: context.requestId,
    ...(context.correlationId ? { correlationId: context.correlationId } : {}),
  };
}

function ownerContextOf(
  workspace: string,
  ownerId: string,
  baseContext: ExecutionContext,
  role: ExecutionContext["role"] = "member",
): ExecutionContext {
  return {
    workspace,
    actor: { id: ownerId, name: ownerId, kind: "person" },
    role: role && role !== "guest" ? role : "member",
    scopes: ["read", "write"],
    channel: baseContext.channel,
    requestId: baseContext.requestId,
    ...(baseContext.correlationId ? { correlationId: baseContext.correlationId } : {}),
  };
}

function requireMemberOrAdminService(context: ExecutionContext, action: string): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", `External guests cannot ${action}.`);
  }
  if (context.actor.kind === "service" && !administers(context.role)) {
    throw new WorkspaceError("forbidden", `Non-administrative service accounts cannot ${action}.`);
  }
}

function validateUploadFileName(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed === "."
    || trimmed === ".."
    || /(^|[\\/])\.\.?($|[\\/])/.test(trimmed)
    || INVALID_FILENAME_CHAR_RE.test(raw)
  ) {
    throw new WorkspaceError("invalid_input", "Uploaded file name contains invalid path or control characters.");
  }
  const cleanName = trimmed.replace(/[/\\?%*:|"<>]/g, "_").trim().slice(0, 180);
  if (!cleanName || cleanName === "." || cleanName === "..") {
    throw new WorkspaceError("invalid_input", "Uploaded file name is invalid.");
  }
  return cleanName;
}

function sanitizeUploadMediaType(raw: string | undefined): string {
  const base = (raw ?? "").split(";")[0].trim().toLowerCase();
  if (!base) return "application/octet-stream";
  if (!MIME_TYPE_RE.test(base)) {
    throw new WorkspaceError("invalid_input", "Uploaded file mediaType is not a valid MIME type.");
  }
  if (ACTIVE_CONTENT_MEDIA_TYPES.has(base) || base.endsWith("+xml") || base.includes("javascript") || base.includes("html")) {
    return "application/octet-stream";
  }
  return base;
}

function coverOf(form: StoredForm) {
  const first = form.sections.reduce<FormSection | undefined>((current, section) =>
    !current || section.order < current.order ? section : current, undefined);
  return {
    title: form.title.slice(0, 1024),
    accentColor: form.theme.accentColor,
    backgroundColor: form.theme.backgroundColor,
    questions: form.questions.filter(q => q.sectionId === first?.id).sort((a, b) => a.order - b.order)
      .slice(0, 2).map(({ title, type, required }) => ({ title: title.slice(0, 1024), type, required: Boolean(required) })),
  };
}

function sanitizeFormForRespondent(
  form: StoredForm,
  extras?: { challengeRequired?: boolean; challenge?: PublicChallengePayload; aiDisclosure?: FileAiDisclosureSummary },
): RespondentFormView {
  const signIn = evaluateSignInRequirement(form);
  return {
    id: form.id,
    title: form.title,
    description: form.description,
    status: form.status,
    acceptingResponses: form.publishing.acceptingResponses,
    requiresSignIn: signIn.required,
    signInReasons: signIn.reasons,
    theme: form.theme,
    sections: form.sections,
    questions: form.questions.map((q) => {
      const { quiz, baseFieldId: _baseFieldId, linkedField: _linkedField, ...rest } = q;
      return {
        ...rest,
        ...(form.quizConfig.enabled && quiz && form.quizConfig.showPointValues
          ? { quiz: { points: quiz.points, showPointValues: true } }
          : {}),
      };
    }),
    quizEnabled: form.quizConfig.enabled,
    showPointValues: form.quizConfig.enabled && form.quizConfig.showPointValues,
    collectIdentity: form.publishing.collectIdentity,
    anonymousInternal: form.publishing.anonymousInternal,
    limitOneResponse: form.publishing.limitOneResponse,
    allowEditAfterSubmit: form.publishing.allowEditAfterSubmit,
    shuffleQuestions: Boolean(form.publishing.shuffleQuestions),
    closingAt: form.publishing.closingAt ?? null,
    maxResponses: form.publishing.maxResponses ?? null,
    ...(form.publishing.prefillableQuestionIds !== undefined
      ? { prefillableQuestionIds: form.publishing.prefillableQuestionIds }
      : {}),
    postSubmit: form.postSubmit,
    ...(extras?.challengeRequired !== undefined ? { challengeRequired: extras.challengeRequired } : {}),
    ...(extras?.challenge ? { challenge: extras.challenge } : {}),
    ...(extras?.aiDisclosure?.containsAiGenerated ? { aiDisclosure: extras.aiDisclosure } : {}),
  };
}

/** Redacts editor-only secrets (`publicToken`, `uploadFolderId`, audience lists, quiz answer keys) for read-only viewers. */
function sanitizeFormForReader(form: StoredForm): FormDefinition {
  return {
    ...form,
    publicToken: null,
    uploadFolderId: null,
    publishing: {
      ...form.publishing,
      audience: { kind: form.publishing.audience.kind },
    },
    questions: form.questions.map((q) => {
      if (!q.quiz) return q;
      const { points, manualGrading } = q.quiz;
      return {
        ...q,
        quiz: {
          points,
          ...(manualGrading !== undefined ? { manualGrading } : {}),
        },
      };
    }),
  };
}

// Form names are trimmed for Drive. Keep formatting offsets relative to the stored name.
function trimTitleFormat(raw: string, theme: FormTheme) {
  const format = theme.header?.titleFormat;
  if (!format || raw === raw.trim()) return;
  const leading = raw.slice(0, raw.length - raw.trimStart().length).split("\n");
  const titleFormat = raw.trim().split("\n").map((line, index) => {
    const offset = index === 0 ? leading.at(-1)!.length : 0;
    const runs = [];
    for (const run of format[leading.length - 1 + index]?.runs ?? []) {
      if (run.end <= offset || !line.length) continue;
      runs.push({ ...run, end: Math.min(line.length, run.end - offset) });
      if (run.end >= line.length + offset) break;
    }
    return { runs };
  });
  theme.header = { ...theme.header, titleFormat };
}

function defaultSectionsAndQuestions(words: ReturnType<typeof starterDefaults>): { sections: FormSection[]; questions: FormQuestion[] } {
  return {
    sections: [{ id: "sec-1", title: words.section, description: "", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q-1", sectionId: "sec-1", order: 0, type: "short_answer", title: words.question, required: false }],
  };
}

export function createFormsService(options: FormsServiceOptions) {
  const {
    repository,
    documents,
    officeForms,
    configuration,
    events,
    memberships,
    fileLabels,
    notifications,
    models,
    malwareScanner,
    sealer,
    signingKey,
  } = options;
  const now = options.now ?? Date.now;
  const submitRateLimiter = new FormsPublicRateLimiter();
  const challengeRateLimiter = new FormsPublicRateLimiter();
  const publicLookupRateLimiter = new FormsPublicRateLimiter();
  const publicMissRateLimiter = new FormsPublicRateLimiter();

  async function coverableForm(workspace: string, fileId: string) {
    const form = await repository.getFormByFileId(workspace, fileId);
    if (!form) return;
    const base = await documents.entry(workspace, form.baseFileId);
    if (!base || base.inTrash || base.protected || await documents.permitsCover?.(workspace, form.baseFileId) === false) return;
    return form;
  }

  function assertPreLookupAllowed(bucket: string, clientHash: string, ts: number, message: string): void {
    const missKey = `public-miss:ip:${clientHash}`;
    if (publicMissRateLimiter.count(missKey, ts) >= PUBLIC_MISS_IP_LIMIT_PER_MINUTE) {
      const missCheck = publicMissRateLimiter.check(missKey, PUBLIC_MISS_IP_LIMIT_PER_MINUTE, ts);
      throw new WorkspaceError("rate_limited", message, {
        retryable: true,
        retryAfter: missCheck.allowed ? 60 : missCheck.retryAfterSeconds,
      });
    }
    const ceilingCheck = publicLookupRateLimiter.check(`${bucket}:ip:${clientHash}`, PUBLIC_LOOKUP_IP_CEILING_PER_MINUTE, ts);
    if (!ceilingCheck.allowed) {
      throw new WorkspaceError("rate_limited", message, {
        retryable: true,
        retryAfter: ceilingCheck.retryAfterSeconds,
      });
    }
  }

  function recordPublicMiss(clientHash: string, ts: number): void {
    publicMissRateLimiter.check(`public-miss:ip:${clientHash}`, PUBLIC_MISS_IP_LIMIT_PER_MINUTE, ts);
  }
  const inflightUnchallenged = new Map<string, number>();
  const uploadFolderLocks = new Map<string, Promise<string>>();
  let lastPrunedAt = 0;

  async function maybePrunePublicState(ts: number): Promise<void> {
    if (ts - lastPrunedAt < RATE_WINDOW_MS) return;
    lastPrunedAt = ts;
    const windowStart = Math.floor(ts / RATE_WINDOW_MS) * RATE_WINDOW_MS;
    await Promise.all([
      repository.pruneExpiredChallenges(ts).catch(() => 0),
      repository.pruneRateLimits(windowStart - RATE_WINDOW_MS).catch(() => 0),
    ]);
  }

  async function effectivePolicy(workspace: string, user?: string): Promise<EffectiveFormsPolicy> {
    const at = placesOf(workspace, user);
    const [
      pub,
      anon,
      extUp,
      maxBytes,
      retention,
      ipLimit,
      formLimit,
      challengeAfter,
    ] = await Promise.all([
      configuration.resolve("forms.public.allowed", at),
      configuration.resolve("forms.anonymous.allowed", at),
      configuration.resolve("forms.externalUploads.allowed", at),
      configuration.resolve("forms.upload.maxBytes", at),
      configuration.resolve("forms.retention.defaultDays", at),
      configuration.value<number>("forms.public.rateLimitPerIpPerMinute", at),
      configuration.value<number>("forms.public.rateLimitPerFormPerMinute", at),
      configuration.value<number>("forms.public.challengeAfter", at),
    ]);
    return {
      publicAllowed: { value: Boolean(pub.value ?? false), source: pub.source, ...(pub.locked ? { locked: true } : {}) },
      anonymousAllowed: { value: Boolean(anon.value ?? true), source: anon.source, ...(anon.locked ? { locked: true } : {}) },
      externalUploadsAllowed: { value: Boolean(extUp.value ?? false), source: extUp.source, ...(extUp.locked ? { locked: true } : {}) },
      uploadMaxBytes: { value: Number(maxBytes.value ?? 10 * 1024 * 1024), source: maxBytes.source, ...(maxBytes.locked ? { locked: true } : {}) },
      retentionDefaultDays: { value: Number(retention.value ?? 365), source: retention.source, ...(retention.locked ? { locked: true } : {}) },
      publicRateLimitPerIpPerMinute: Number(ipLimit ?? 10),
      publicRateLimitPerFormPerMinute: Number(formLimit ?? 120),
      publicChallengeAfter: Number(challengeAfter ?? 2),
    };
  }

  /** Checks BP30 sensitivity labels on the bound smart table (`noExternalSharing` blocks public publishing!). */
  async function checkNoExternalSharingLabel(workspace: string, baseFileId: string): Promise<string | undefined> {
    const attached = await fileLabels?.fileLabels?.(workspace, baseFileId);
    if (!attached?.length) return undefined;
    const blocking = attached.find((lbl) => lbl.rules?.noExternalSharing === true);
    return blocking?.labelName;
  }

  async function requireEditor(context: ExecutionContext, form: StoredForm): Promise<void> {
    const canEdit = await documents.allowed(callerOf(context), form.baseFileId, "edit");
    if (!canEdit) {
      throw new WorkspaceError("forbidden", "Editing this form requires edit permission on its bound smart table.");
    }
  }

  async function requireReader(context: ExecutionContext, form: StoredForm): Promise<void> {
    const canRead = await documents.allowed(callerOf(context), form.baseFileId, "read");
    if (!canRead) {
      throw new WorkspaceError("forbidden", "Reading responses requires read permission on this form's bound smart table.");
    }
  }

  async function isInPublishedAudience(context: ExecutionContext, form: StoredForm): Promise<boolean> {
    if (form.status !== "published") return false;
    if (context.workspace !== form.workspaceId) return false;
    // BP30 sensitivity labels forbidding external sharing always block external guests across every audience kind.
    if (context.role === "guest") {
      const blockedLabel = await checkNoExternalSharingLabel(form.workspaceId, form.baseFileId);
      if (blockedLabel) return false;
    }
    const audience = form.publishing.audience;
    const userId = context.actor.id;
    switch (audience.kind) {
      case "public": {
        const pol = await effectivePolicy(form.workspaceId, form.createdBy);
        if (!pol.publicAllowed.value) return false;
        const blockedLabel = await checkNoExternalSharingLabel(form.workspaceId, form.baseFileId);
        if (blockedLabel) return false;
        return true;
      }
      case "organization":
        return context.role !== "guest" && context.actor.kind !== "service" && context.actor.kind !== "system";
      case "users":
        return (audience.userIds ?? []).includes(userId);
      case "groups": {
        if (context.actor.kind === "service" || !audience.groupIds?.length || !memberships) return false;
        const userGroups = new Set(await memberships.groupsOf(form.workspaceId, userId));
        return audience.groupIds.some((gid) => userGroups.has(gid));
      }
      case "org_roles": {
        if (context.actor.kind === "service" || !audience.orgRoleIds?.length) return false;
        const rolesPort = options.orgRoles?.();
        if (!rolesPort) return false;
        const held = new Set(await rolesPort.rolesHeldBy(form.workspaceId, userId));
        return audience.orgRoleIds.some((rid) => held.has(rid));
      }
      case "departments": {
        if (context.actor.kind === "service" || !audience.departments?.length || !memberships) return false;
        if (memberships.departmentMemberUserIds) {
          for (const target of audience.departments) {
            const members = await memberships.departmentMemberUserIds(
              form.workspaceId,
              target.departmentId,
              target.includeDescendants,
            );
            if (members.includes(userId)) return true;
          }
          return false;
        }
        if (!memberships.departmentChain) return false;
        const chain = await memberships.departmentChain(form.workspaceId, { user: userId });
        if (!chain.length) return false;
        const leaf = chain[chain.length - 1];
        return audience.departments.some((target) =>
          target.includeDescendants ? chain.includes(target.departmentId) : leaf === target.departmentId,
        );
      }
      default:
        return false;
    }
  }

  async function resolveBaseOwnerId(workspace: string, baseFileId: string, fallbackUserId: string): Promise<string> {
    const entry = await documents.entry(workspace, baseFileId);
    // Never return a Shared Drive ID as the acting user ID; pick the human file owner or creator fallback.
    if (entry?.owner && entry.owner !== entry.driveId) return entry.owner;
    if (entry?.accessOwner && entry.accessOwner !== entry.driveId) return entry.accessOwner;
    return fallbackUserId;
  }

  async function uploaderTagFor(form: StoredForm, userId: string): Promise<string> {
    if (!form.publishing.anonymousInternal) return userId;
    const key = await ensureDedupKey(form.workspaceId, form.id);
    const digest = createHmac("sha256", key).update(`forms.upload.v1:${form.workspaceId}:${form.id}:${userId}`).digest("hex").slice(0, 32);
    return `anon:${digest}`;
  }

  async function saveUploadFolder(form: StoredForm, folderId: string, caller: ReturnType<typeof callerOf>) {
    const updated = { ...form, uploadFolderId: folderId, version: form.version + 1, updatedAt: now() };
    return repository.atomically(async store => {
      const saved = await store.updateForm(updated, form.version);
      if (saved && caller.context) {
        await events?.publish(caller.context, formEvents.formChanged.type, {
          formId: form.id, baseFileId: form.baseFileId, version: updated.version,
        }, { subject: form.id });
      }
      return saved;
    });
  }

  async function ensureUploadFolder(form: StoredForm, ownerCaller: ReturnType<typeof callerOf>): Promise<string> {
    if (form.uploadFolderId) return form.uploadFolderId;
    const lockKey = `${form.workspaceId}:${form.id}`;
    const inflight = uploadFolderLocks.get(lockKey);
    if (inflight) return inflight;
    const promise = (async () => {
      const latest = await repository.getForm(form.workspaceId, form.id);
      if (!latest) throw new WorkspaceError("not_found", "Form not found.");
      if (latest.uploadFolderId) return latest.uploadFolderId;
      const formEntry = await documents.entry(latest.workspaceId, latest.fileId);
      const createdFolder = await documents.create(ownerCaller, {
        id: randomUUID(),
        kind: "folder",
        name: `${latest.title} (File responses)`,
        parentId: formEntry?.parentId ?? null,
      });
      const saved = await saveUploadFolder(latest, createdFolder.id, ownerCaller);
      if (saved) return createdFolder.id;
      // Concurrent form update or folder creation: re-read; if another folder won, trash the duplicate cleanly.
      const reread = await repository.getForm(form.workspaceId, form.id);
      if (reread?.uploadFolderId) {
        await documents.trash?.(ownerCaller, createdFolder.id).catch(() => undefined);
        return reread.uploadFolderId;
      }
      if (reread) {
        const retried = await saveUploadFolder(reread, createdFolder.id, ownerCaller);
        if (retried) return createdFolder.id;
        const finalRead = await repository.getForm(form.workspaceId, form.id);
        if (finalRead?.uploadFolderId) {
          await documents.trash?.(ownerCaller, createdFolder.id).catch(() => undefined);
          return finalRead.uploadFolderId;
        }
      }
      await documents.trash?.(ownerCaller, createdFolder.id).catch(() => undefined);
      throw new WorkspaceError("conflict", "Could not initialize the form upload folder concurrently. Please retry.");
    })().finally(() => {
      uploadFolderLocks.delete(lockKey);
    });
    uploadFolderLocks.set(lockKey, promise);
    return promise;
  }

  async function ensureDedupKey(workspaceId: string, formId: string, store: FormsRepository = repository): Promise<Buffer> {
    const existing = await store.getDedupKey(workspaceId, formId);
    if (existing) {
      return Buffer.from(sealer.open(existing.sealedKey), "base64");
    }
    const raw = randomBytes(32);
    await store.putDedupKey({
      workspaceId,
      formId,
      sealedKey: sealer.seal(raw.toString("base64")),
      createdAt: now(),
    });
    const reread = await store.getDedupKey(workspaceId, formId);
    return reread ? Buffer.from(sealer.open(reread.sealedKey), "base64") : raw;
  }

  function toResponseView(
    form: StoredForm,
    stored: StoredFormResponse,
    peopleById: Map<string, { name: string; email?: string }> = new Map(),
  ): FormResponseView {
    const person = stored.respondentUserId ? peopleById.get(stored.respondentUserId) : undefined;
    const computed = form.quizConfig.enabled
      ? gradeQuizResponse(form, stored.answers, stored.manualGrades)
      : undefined;
    return {
      id: stored.id,
      workspaceId: stored.workspaceId,
      formId: stored.formId,
      baseRecordId: stored.baseRecordId,
      respondentUserId: form.publishing.anonymousInternal ? null : stored.respondentUserId,
      ...(form.publishing.anonymousInternal
        ? {}
        : {
            respondentName: person?.name ?? null,
            respondentEmail: person?.email ?? null,
          }),
      respondentInputEmail: form.publishing.anonymousInternal ? null : stored.respondentInputEmail,
      answers: stored.answers,
      scoreEarned: stored.scoreEarned,
      scorePossible: stored.scorePossible,
      gradeStatus: stored.gradeStatus,
      gradeReleasedAt: stored.gradeReleasedAt,
      ...(Object.keys(stored.manualGrades).length ? { manualGrades: stored.manualGrades } : {}),
      ...(computed?.questionGrades.length ? { questionGrades: computed.questionGrades } : {}),
      recordLocked: stored.recordLocked,
      version: stored.version,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    };
  }

  async function syncLinkedSheetIfConfigured(form: StoredForm, context: ExecutionContext): Promise<void> {
    if (!form.linkedSheetFileId) return;
    const ownerId = await resolveBaseOwnerId(form.workspaceId, form.linkedSheetFileId, form.createdBy);
    const allResponses = await repository.listResponses(form.workspaceId, form.id);
    const sortedQs = [...form.questions].sort((a, b) => a.order - b.order);
    const headers = [
      "Submitted At",
      ...(form.publishing.anonymousInternal ? [] : ["Respondent"]),
      ...sortedQs.map((q) => neutralizeSpreadsheetFormula(q.title)),
      ...(form.quizConfig.enabled ? ["Score", "Grade Status"] : []),
    ];
    const rowMap: Record<string, number> = {};
    const rows = allResponses.map((resp, idx) => {
      rowMap[resp.id] = idx + 2;
      return [
        new Date(resp.createdAt).toISOString(),
        ...(form.publishing.anonymousInternal ? [] : [neutralizeSpreadsheetFormula(resp.respondentUserId ?? resp.respondentInputEmail ?? "Anonymous")]),
        ...sortedQs.map((q) => formatAnswerForSheet(q, resp.answers[q.id] ?? null)),
        ...(form.quizConfig.enabled ? [resp.scoreEarned ?? null, resp.gradeStatus] : []),
      ];
    });
    try {
      await officeForms.syncLinkedSheet({
        workspace: form.workspaceId,
        sheetFileId: form.linkedSheetFileId,
        ownerId,
        sheetName: "Form Responses",
        headers,
        rows,
        context,
      });
      await repository.putSheetSyncState({
        workspaceId: form.workspaceId,
        formId: form.id,
        sheetFileId: form.linkedSheetFileId,
        lastSyncedAt: now(),
        syncedCount: allResponses.length,
        rowMap,
      });
    } catch {
      // Never fail a response submission if a linked sheet was trashed/moved independently.
    }
  }

  async function lockClosedFormRecordsIfNeeded(form: StoredForm, context: ExecutionContext): Promise<number> {
    const responses = await repository.listResponses(form.workspaceId, form.id);
    const unlocked = responses.filter((r) => !r.recordLocked);
    if (!unlocked.length) return 0;
    const ownerId = await resolveBaseOwnerId(form.workspaceId, form.baseFileId, form.createdBy);
    const ownerCaller = callerOf(ownerContextOf(form.workspaceId, ownerId, context));
    const result = await officeForms.setRecordsReadOnly(
      ownerCaller,
      form.baseFileId,
      form.tableId,
      unlocked.map((r) => r.baseRecordId),
      true,
    );
    await repository.markResponsesLocked(form.workspaceId, form.id, unlocked.map((r) => r.id), true, now());
    return result.updated;
  }

  async function responseClosure(form: StoredForm) {
    if (form.status !== "published" || !form.publishing.acceptingResponses) return "paused";
    if (form.publishing.closingAt && now() >= form.publishing.closingAt) return "expired";
    if (form.publishing.maxResponses && form.publishing.maxResponses > 0) {
      const count = await repository.countResponses(form.workspaceId, form.id);
      if (count >= form.publishing.maxResponses) return "full";
    }
    return undefined;
  }

  async function ensureClosedNotExpired(form: StoredForm, context: ExecutionContext): Promise<void> {
    const reason = await responseClosure(form);
    if (!reason) return;
    if (reason === "paused") throw new WorkspaceError("forbidden", "This form is not currently accepting responses.");
    // Only the submission path locks records. Access review must be read-only.
    await lockClosedFormRecordsIfNeeded(form, context).catch(() => undefined);
    if (reason === "expired") throw new WorkspaceError("forbidden", "This form has passed its closing date and is no longer accepting responses.");
    throw new WorkspaceError("forbidden", "This form has reached its maximum number of responses.");
  }

  function fieldError(context: ExecutionContext, error: unknown): never {
    if (error instanceof WorkspaceError && error.code === "conflict") {
      const { detail } = error.toBody();
      if (typeof detail === "object" && detail?.reason === "linked_field_changed") {
        throw new WorkspaceError("conflict", starterDefaults(context.localization?.uiLocale).fieldChanged, { detail });
      }
    }
    throw error;
  }

  function desiredField(q: FormQuestion): DesiredBaseField {
    return {
      questionId: q.id,
      fieldId: q.baseFieldId,
      linkedField: q.linkedField,
      name: q.title || q.id,
      type: baseFieldTypeForQuestion(q.type),
      options: q.options?.map((o) => o.label),
    };
  }

  function linkedFields(form: StoredForm) {
    if (!form.publishing.mappedFieldsOnly) return undefined;
    return form.questions.filter((q) => q.linkedField).map(desiredField);
  }

  /** Syncs questions 1:1 to Univer Bases smart table fields and returns questions populated with `baseFieldId`. */
  async function syncFormQuestionsToBase(
    context: ExecutionContext,
    baseFileId: string,
    tableId: string | undefined,
    questions: FormQuestion[],
    mappedFieldsOnly: boolean | undefined,
  ): Promise<{ tableId: string; tableName: string; questions: FormQuestion[] }> {
    const desired = questions.map(desiredField);
    const bound = new Set<string>();
    for (const [index, field] of desired.entries()) {
      const q = questions[index];
      if (field.fieldId && bound.has(field.fieldId)) {
        throw new WorkspaceError("invalid_input", starterDefaults(context.localization?.uiLocale).invalidBinding);
      }
      if (field.linkedField && (!field.fieldId || !tableId || q.allowOther || !questionTypesForField(field).includes(q.type))) {
        throw new WorkspaceError("invalid_input", starterDefaults(context.localization?.uiLocale).invalidBinding);
      }
      if (field.fieldId) bound.add(field.fieldId);
    }
    const synced = await officeForms.syncBaseFields(callerOf(context), baseFileId, tableId, desired, mappedFieldsOnly)
      .catch((error) => fieldError(context, error));
    const updatedQuestions = questions.map((q) => ({
      ...q,
      baseFieldId: synced.fieldIds[q.id] ?? q.baseFieldId,
    }));
    return { tableId: synced.tableId, tableName: synced.tableName, questions: updatedQuestions };
  }

  async function requireFormDeletion(context: ExecutionContext, existing: StoredForm) {
    const allResponses: StoredFormResponse[] = [];
    for (let offset = 0; ; offset += 500) {
      const batch = await repository.listResponses(context.workspace, existing.id, { limit: 500, offset });
      allResponses.push(...batch);
      if (batch.length < 500) break;
    }

    if (allResponses.some((r) => r.recordLocked)) {
      throw new WorkspaceError(
        "forbidden",
        "This form contains locked responses (graded quizzes or closed form records) and cannot be deleted while locked.",
      );
    }

    const retentionPort = options.retention?.();
    if (retentionPort) {
      const asOf = now();
      const formHold = await retentionPort.canDeleteByPolicy(context, {
        app: "forms",
        resourceId: existing.id,
        containerId: existing.id,
        createdAt: existing.createdAt,
        asOf,
      });
      if (!formHold.allowed && formHold.blockedBy === "hold") {
        throw new WorkspaceError(
          "forbidden",
          formHold.reason ?? "This form is preserved by an active legal hold and cannot be deleted.",
        );
      }
      for (const r of allResponses) {
        const respHold = await retentionPort.canDeleteByPolicy(context, {
          app: "forms",
          resourceId: r.id,
          containerId: existing.id,
          ...(r.respondentUserId ? { userIds: [r.respondentUserId] } : {}),
          createdAt: r.createdAt,
          asOf,
        });
        if (!respHold.allowed && respHold.blockedBy === "hold") {
          throw new WorkspaceError(
            "forbidden",
            respHold.reason ?? "This form contains responses preserved by an active legal hold and cannot be deleted.",
          );
        }
      }
    }
  }

  async function requireResponseDeletion(context: ExecutionContext, form: StoredForm, stored: StoredFormResponse) {
    if (stored.recordLocked) {
      throw new WorkspaceError("forbidden", "This response is locked read-only (graded quiz or closed form) and cannot be deleted.");
    }
    const retentionPort = options.retention?.();
    if (retentionPort) {
      const holdDecision = await retentionPort.canDeleteByPolicy(context, {
        app: "forms",
        resourceId: stored.id,
        containerId: form.id,
        ...(stored.respondentUserId ? { userIds: [stored.respondentUserId] } : {}),
        createdAt: stored.createdAt,
        asOf: now(),
      });
      if (!holdDecision.allowed && holdDecision.blockedBy === "hold") {
        throw new WorkspaceError(
          "forbidden",
          holdDecision.reason ?? "This form response is preserved by an active legal hold and cannot be deleted.",
        );
      }
    }
  }

  return {
    // Called only after the bound table grants editing. Keep the mutation gates read-only for access reviews.
    async reviewRestrictions(context: ExecutionContext, form: StoredForm, response?: StoredFormResponse) {
      try {
        if (response) {
          await requireResponseDeletion(context, form, response);
        } else {
          requireMemberOrAdminService(context, "update forms");
          await requireFormDeletion(context, form);
        }
      } catch (error) {
        if (!(error instanceof WorkspaceError && error.code === "forbidden")) throw error;
        return { actions: { delete: false, ...(!response && context.role === "guest" && { edit: false }) } };
      }
    },

    async publicForms(workspace: string) {
      const result = [];
      for (const form of await repository.listForms(workspace)) {
        if (!form.publicToken || form.status !== "published" || form.publishing.audience.kind !== "public") continue;
        if (evaluateSignInRequirement(form).required) continue;
        if (!(await effectivePolicy(workspace, form.createdBy)).publicAllowed.value) continue;
        if (await checkNoExternalSharingLabel(workspace, form.baseFileId)) continue;
        result.push({ id: form.id, name: form.title, fileId: form.fileId, closed: Boolean(await responseClosure(form)) });
      }
      return result;
    },
    coverPages: {
      async draftVersion(workspace: string, id: string) {
        return (await coverableForm(workspace, id))?.version;
      },
      async versionFor(context: ExecutionContext, id: string) {
        const form = await coverableForm(context.workspace, id);
        if (!form) return;
        if (await documents.allowed(callerOf(context), form.baseFileId, "read") || await isInPublishedAudience(context, form)) return form.version;
      },
      async snapshot(workspace: string, id: string, version: number) {
        const form = await coverableForm(workspace, id);
        if (form?.version === version) return coverOf(form);
      },
      async relatedFiles(workspace: string, baseId: string) {
        return (await repository.listFormsByBaseFile(workspace, baseId)).map(form => form.fileId);
      },
    },
    effectivePolicy,
    async policyForCaller(context: ExecutionContext): Promise<EffectiveFormsPolicy> {
      requireMemberOrAdminService(context, "read Forms governance policy");
      return effectivePolicy(context.workspace, context.actor.id);
    },
    listTemplates(context?: ExecutionContext) {
      if (context) requireMemberOrAdminService(context, "list form templates");
      return formTemplates.map((template) => localizeStarter(template, context?.localization?.uiLocale));
    },

    async formFields(context: ExecutionContext, input: { baseFileId: string; tableId?: string }) {
      requireMemberOrAdminService(context, "choose form fields");
      const caller = callerOf(context);
      if (!await documents.allowed(caller, input.baseFileId, "edit")) {
        throw new WorkspaceError("forbidden", starterDefaults(context.localization?.uiLocale).fieldAccess);
      }
      return officeForms.readBaseSchema(caller, input.baseFileId, input.tableId);
    },

    async createForm(
      context: ExecutionContext,
      input: {
        title: string;
        description?: string;
        folder?: string | null;
        baseFileId?: string;
        tableId?: string;
        templateId?: string;
        fromAiDraft?: boolean;
        theme?: Partial<FormTheme>;
        sections?: FormSection[];
        questions?: FormQuestion[];
        quizConfig?: Partial<FormQuizConfig>;
        publishing?: Partial<FormPublishing>;
        postSubmit?: Partial<FormPostSubmit>;
      },
    ): Promise<FormDefinition> {
      requireMemberOrAdminService(context, "create forms");
      const locale = context.localization?.uiLocale;
      const words = starterDefaults(locale);
      const title = input.title?.trim();
      if (!title) throw new WorkspaceError("invalid_input", words.titleRequired);
      const source = input.templateId ? templateById(input.templateId) : undefined;
      if (input.templateId && !source) {
        throw new WorkspaceError("not_found", `Unknown form template "${input.templateId}".`);
      }

      const tpl = source && localizeStarter(source, locale);
      const defaults = defaultSectionsAndQuestions(words);
      const sections: FormSection[] = input.sections?.length
        ? input.sections
        : tpl?.sections ?? defaults.sections;
      const questions = input.questions ?? tpl?.questions ?? defaults.questions;
      if (!input.baseFileId && questions.some((q) => q.linkedField)) {
        throw new WorkspaceError("invalid_input", words.invalidBinding);
      }
      const theme: FormTheme = { ...defaultTheme(), ...(tpl?.theme ?? {}), ...(input.theme ?? {}) };
      const quizConfig: FormQuizConfig = { ...defaultQuizConfig(), ...(tpl?.quizConfig ?? {}), ...(input.quizConfig ?? {}) };
      const publishing: FormPublishing = { ...defaultPublishing(), ...(tpl?.publishing ?? {}), ...(input.publishing ?? {}) };
      publishing.mappedFieldsOnly = questions.some((q) => q.linkedField) || undefined;
      const postSubmit: FormPostSubmit = { ...defaultPostSubmit(), confirmationMessage: words.confirmation, ...(tpl?.postSubmit ?? {}), ...(input.postSubmit ?? {}) };

      const structureIssues = validateFormStructure({ sections, questions, theme }, words);
      if (structureIssues.length) {
        throw new WorkspaceError("invalid_input", structureIssues.map((i) => i.message).join(" "));
      }

      trimTitleFormat(input.title, theme);

      if (publishing.anonymousInternal) {
        const pol = await effectivePolicy(context.workspace, context.actor.id);
        if (!pol.anonymousAllowed.value) {
          throw new WorkspaceError("forbidden", "Anonymous internal forms are disabled by organization policy.");
        }
        publishing.collectIdentity = "do_not_collect";
      }

      const caller = callerOf(context);
      let baseFileId = input.baseFileId;
      let parentId: string | null = input.folder ?? null;

      if (baseFileId) {
        const existingBase = await documents.find(caller, baseFileId);
        if (!existingBase || existingBase.kind !== "base") {
          throw new WorkspaceError("not_found", "Bound smart table not found or is not a smart table (base).");
        }
        if (!await documents.allowed(caller, baseFileId, "edit")) {
          throw new WorkspaceError("forbidden", "Creating a form on an existing smart table requires edit permission on that smart table.");
        }
        parentId = input.folder !== undefined ? input.folder : existingBase.parentId;
      } else {
        // Create the 1:1 bound Univer Bases smart table beside the form in creator's Drive (C.1).
        const baseFile = await documents.create(caller, {
          id: randomUUID(),
          kind: "base",
          name: words.responses(title),
          parentId,
        });
        baseFileId = baseFile.id;
      }

      // Sync form questions 1:1 to smart table fields via OFFICE_FORMS_PORT.
      const synced = await syncFormQuestionsToBase(context, baseFileId, input.tableId, questions, publishing.mappedFieldsOnly);

      // Create the Drive catalog entry for the form itself (`kind: "form"`).
      const formId = randomUUID();
      const formFile = await documents.create(caller, {
        id: formId,
        kind: FORM_KIND,
        name: title,
        parentId,
      });

      const ts = now();
      const stored: StoredForm = {
        id: formId,
        workspaceId: context.workspace,
        fileId: formFile.id,
        baseFileId,
        tableId: synced.tableId,
        tableName: synced.tableName,
        linkedSheetFileId: null,
        uploadFolderId: null,
        publicToken: null,
        status: "draft",
        title,
        description: input.description ?? tpl?.description ?? "",
        theme,
        sections,
        questions: synced.questions,
        quizConfig,
        publishing,
        postSubmit,
        templateId: tpl?.id ?? null,
        version: 1,
        createdBy: context.actor.id,
        createdAt: ts,
        updatedAt: ts,
        publishedAt: null,
        closedAt: null,
      };

      await repository.atomically(async (store) => {
        await store.createForm(stored);
        if (stored.publishing.anonymousInternal) {
          await ensureDedupKey(context.workspace, formId, store);
        }
        await events?.publish(context, formEvents.formCreated.type, {
          formId: stored.id,
          fileId: stored.fileId,
          baseFileId: stored.baseFileId,
          tableId: stored.tableId,
          ...(stored.templateId ? { templateId: stored.templateId } : {}),
        }, { subject: stored.id });
      });

      const recordDisclosure = (modelUse: string) => options.aiDisclosure?.()?.recordDisclosure({
        workspace: context.workspace,
        resourceType: "forms.form",
        resourceId: stored.id,
        contentKind: "published",
        modelUse,
        standards: ["c2pa", "gb45438"],
        humanEdited: false,
        sourceOrigin: "generated",
      }).catch(() => undefined);
      if (agentCall(context) || context.actor.kind === "service") await recordDisclosure("forms.agent.create");
      if (input.fromAiDraft) await recordDisclosure("forms.draft");

      return stored;
    },

    async getForm(
      context: ExecutionContext,
      formId: string,
    ): Promise<{
      mode: "editor" | "reader" | "respondent";
      canEdit: boolean;
      canReadResponses: boolean;
      requiresSignIn: boolean;
      signInReasons: string[];
      form?: FormDefinition;
      respondentForm?: RespondentFormView;
    }> {
      const stored = (await repository.getForm(context.workspace, formId))
        ?? (await repository.getFormByFileId(context.workspace, formId));
      if (!stored) throw new WorkspaceError("not_found", "Form not found.");
      const caller = callerOf(context);
      const canEdit = await documents.allowed(caller, stored.baseFileId, "edit");
      const canRead = canEdit || await documents.allowed(caller, stored.baseFileId, "read");
      const signIn = evaluateSignInRequirement(stored);
      if (canEdit) {
        return { mode: "editor", canEdit: true, canReadResponses: true, requiresSignIn: signIn.required, signInReasons: signIn.reasons, form: stored };
      }
      if (canRead) {
        return { mode: "reader", canEdit: false, canReadResponses: true, requiresSignIn: signIn.required, signInReasons: signIn.reasons, form: sanitizeFormForReader(stored) };
      }
      if (await isInPublishedAudience(context, stored)) {
        const aiDisclosure = (await options.aiDisclosure?.()?.summariesFor(stored.workspaceId, "forms.form", [stored.id]).catch(() => new Map()))?.get(stored.id);
        return {
          mode: "respondent",
          canEdit: false,
          canReadResponses: false,
          requiresSignIn: signIn.required,
          signInReasons: signIn.reasons,
          respondentForm: sanitizeFormForRespondent(stored, { ...(aiDisclosure?.containsAiGenerated ? { aiDisclosure } : {}) }),
        };
      }
      throw new WorkspaceError("not_found", "Form not found or you do not have access to it.");
    },

    async listForms(context: ExecutionContext, options?: { status?: string }): Promise<{
      id: string;
      fileId: string;
      baseFileId?: string;
      tableId?: string;
      linkedSheetFileId?: string | null;
      title: string;
      description: string;
      status: FormDefinition["status"];
      role: "editor" | "reader" | "respondent";
      responseCount?: number;
      quizEnabled: boolean;
      themeAccentColor?: string;
      publicToken?: string | null;
      updatedAt: number;
      createdAt: number;
    }[]> {
      const all = await repository.listForms(context.workspace);
      const caller = callerOf(context);
      const out = [];
      for (const f of all) {
        if (options?.status && f.status !== options.status) continue;
        const canEdit = await documents.allowed(caller, f.baseFileId, "edit");
        const canRead = canEdit || await documents.allowed(caller, f.baseFileId, "read");
        if (canEdit || canRead) {
          const responseCount = await repository.countResponses(context.workspace, f.id);
          out.push({
            id: f.id,
            fileId: f.fileId,
            baseFileId: f.baseFileId,
            tableId: f.tableId,
            linkedSheetFileId: f.linkedSheetFileId ?? null,
            title: f.title,
            description: f.description,
            status: f.status,
            role: canEdit ? "editor" as const : "reader" as const,
            responseCount,
            quizEnabled: f.quizConfig.enabled,
            themeAccentColor: f.theme.accentColor,
            publicToken: canEdit ? (f.publicToken ?? null) : null,
            updatedAt: f.updatedAt,
            createdAt: f.createdAt,
          });
          continue;
        }
        if (await isInPublishedAudience(context, f)) {
          out.push({
            id: f.id,
            fileId: f.fileId,
            title: f.title,
            description: f.description,
            status: f.status,
            role: "respondent" as const,
            quizEnabled: f.quizConfig.enabled,
            themeAccentColor: f.theme.accentColor,
            updatedAt: f.updatedAt,
            createdAt: f.createdAt,
          });
        }
      }
      return out;
    },

    async updateForm(
      context: ExecutionContext,
      input: {
        id: string;
        expectedVersion?: number;
        title?: string;
        description?: string;
        theme?: Partial<FormTheme>;
        sections?: FormSection[];
        questions?: FormQuestion[];
        quizConfig?: Partial<FormQuizConfig>;
        publishing?: Partial<FormPublishing>;
        postSubmit?: Partial<FormPostSubmit>;
      },
    ): Promise<FormDefinition> {
      requireMemberOrAdminService(context, "update forms");
      const existing = await repository.getForm(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, existing);
      if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
        throw new WorkspaceError("conflict", `Form was modified elsewhere (version ${existing.version}, expected ${input.expectedVersion}).`);
      }

      const nextTitle = input.title !== undefined ? input.title.trim() : existing.title;
      if (!nextTitle) throw new WorkspaceError("invalid_input", "Form title cannot be empty.");
      const nextSections = input.sections ?? existing.sections;
      // An autosave can finish while the author is still editing a new question.
      // Keep the assigned column by question ID even if the next draft predates that response.
      const savedQuestions = new Map(existing.questions.map((q) => [q.id, q]));
      const nextQuestions = input.questions?.map((q) => {
        if (!existing.publishing.mappedFieldsOnly) return q;
        const saved = savedQuestions.get(q.id);
        if (!saved?.baseFieldId || (q.baseFieldId && q.baseFieldId !== saved.baseFieldId)) return q;
        return { ...q, baseFieldId: saved.baseFieldId, linkedField: saved.linkedField || q.linkedField };
      }) ?? existing.questions;
      const nextPublishing: FormPublishing = {
        ...existing.publishing,
        ...(input.publishing ?? {}),
        audience: input.publishing?.audience ?? existing.publishing.audience,
        mappedFieldsOnly: existing.publishing.mappedFieldsOnly || nextQuestions.some((q) => q.linkedField) || undefined,
      };
      const nextQuizConfig: FormQuizConfig = { ...existing.quizConfig, ...(input.quizConfig ?? {}) };
      const nextTheme: FormTheme = { ...existing.theme, ...(input.theme ?? {}) };
      // A plain-text update must not transfer old links to unrelated replacement text.
      if (nextTheme.header && !input.theme?.header) {
        nextTheme.header = { ...nextTheme.header };
        if (nextTitle !== existing.title) delete nextTheme.header.titleFormat;
        if (input.description !== undefined && input.description !== existing.description) delete nextTheme.header.descriptionFormat;
      }
      const nextPostSubmit: FormPostSubmit = { ...existing.postSubmit, ...(input.postSubmit ?? {}) };

      const issues = validateFormStructure(
        { sections: nextSections, questions: nextQuestions, theme: nextTheme },
        starterDefaults(context.localization?.uiLocale),
      );
      if (issues.length) {
        throw new WorkspaceError("invalid_input", issues.map((i) => i.message).join(" "));
      }

      if (input.title && input.theme?.header) trimTitleFormat(input.title, nextTheme);

      if (nextPublishing.anonymousInternal) {
        const pol = await effectivePolicy(context.workspace, context.actor.id);
        if (!pol.anonymousAllowed.value) {
          throw new WorkspaceError("forbidden", "Anonymous internal forms are disabled by organization policy.");
        }
        nextPublishing.collectIdentity = "do_not_collect";
      }

      // If audience is public, enforce org policy and BP30 sensitivity labels.
      if (nextPublishing.audience.kind === "public") {
        const pol = await effectivePolicy(context.workspace, context.actor.id);
        if (!pol.publicAllowed.value) {
          throw new WorkspaceError("forbidden", "Public forms (anyone with the link) are disabled by organization policy.");
        }
        const label = await checkNoExternalSharingLabel(context.workspace, existing.baseFileId);
        if (label) {
          throw new WorkspaceError("forbidden", `Bound smart table carries sensitivity label "${label}" forbidding external sharing; public access is refused.`);
        }
      }

      const synced = input.questions
        ? await syncFormQuestionsToBase(context, existing.baseFileId, existing.tableId, nextQuestions, nextPublishing.mappedFieldsOnly)
        : { tableId: existing.tableId, tableName: existing.tableName, questions: existing.questions };

      const ts = now();
      const updated: StoredForm = {
        ...existing,
        title: nextTitle,
        description: input.description !== undefined ? input.description : existing.description,
        theme: nextTheme,
        sections: nextSections,
        questions: synced.questions,
        tableId: synced.tableId,
        tableName: synced.tableName,
        quizConfig: nextQuizConfig,
        publishing: nextPublishing,
        postSubmit: nextPostSubmit,
        version: existing.version + 1,
        updatedAt: ts,
      };

      await repository.atomically(async (store) => {
        const ok = await store.updateForm(updated, existing.version);
        if (!ok) throw new WorkspaceError("conflict", "Form was modified concurrently. Read it again and retry.");
        if (updated.publishing.anonymousInternal) {
          await ensureDedupKey(context.workspace, updated.id, store);
        }
        await events?.publish(context, formEvents.formChanged.type, {
          formId: updated.id,
          baseFileId: updated.baseFileId,
          version: updated.version,
          ...(updated.linkedSheetFileId ? { linkedSheetFileId: updated.linkedSheetFileId } : {}),
        }, { subject: updated.id });
      });

      if (nextTitle !== existing.title && documents.rename) {
        const renamed = await documents.rename(callerOf(context), existing.fileId, nextTitle).then(() => true, () => false);
        if (!renamed) {
          const ownerId = await resolveBaseOwnerId(existing.workspaceId, existing.fileId, existing.createdBy);
          await documents.rename(callerOf(ownerContextOf(existing.workspaceId, ownerId, context)), existing.fileId, nextTitle).catch(() => undefined);
        }
      }

      return updated;
    },

    async publishForm(
      context: ExecutionContext,
      input: { id: string; audience?: FormAudience; publishing?: Partial<FormPublishing> },
    ): Promise<{ form: FormDefinition; publicUrl?: string; requiresSignIn: boolean; signInReasons: string[] }> {
      requireMemberOrAdminService(context, "publish forms");
      const existing = await repository.getForm(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, existing);

      const nextPublishing: FormPublishing = {
        ...existing.publishing,
        ...(input.publishing ?? {}),
        audience: input.audience ?? input.publishing?.audience ?? existing.publishing.audience,
        acceptingResponses: input.publishing?.acceptingResponses ?? true,
        mappedFieldsOnly: existing.publishing.mappedFieldsOnly,
      };

      const pol = await effectivePolicy(context.workspace, context.actor.id);
      if (nextPublishing.anonymousInternal) {
        if (!pol.anonymousAllowed.value) {
          throw new WorkspaceError("forbidden", "Anonymous internal forms are disabled by organization policy.");
        }
        nextPublishing.collectIdentity = "do_not_collect";
      }

      let publicToken = existing.publicToken ?? null;
      if (nextPublishing.audience.kind === "public") {
        if (!pol.publicAllowed.value) {
          throw new WorkspaceError("forbidden", "Publishing forms to anyone with the link is disabled by organization policy.");
        }
        const blockedLabel = await checkNoExternalSharingLabel(context.workspace, existing.baseFileId);
        if (blockedLabel) {
          throw new WorkspaceError("forbidden", `Cannot publish publicly: bound smart table carries sensitivity label "${blockedLabel}" with noExternalSharing.`);
        }
        if (!publicToken) {
          publicToken = randomBytes(24).toString("base64url");
        }
      }

      const ts = now();
      const updated: StoredForm = {
        ...existing,
        status: "published",
        publicToken,
        publishing: nextPublishing,
        publishedAt: existing.publishedAt ?? ts,
        closedAt: null,
        version: existing.version + 1,
        updatedAt: ts,
      };

      const signIn = evaluateSignInRequirement(updated);

      await repository.atomically(async (store) => {
        const ok = await store.updateForm(updated, existing.version);
        if (!ok) throw new WorkspaceError("conflict", "Form changed while publishing. Retry.");
        if (updated.publishing.anonymousInternal) {
          await ensureDedupKey(context.workspace, updated.id, store);
        }
        await events?.publish(context, formEvents.formPublished.type, {
          formId: updated.id,
          audienceKind: updated.publishing.audience.kind,
          requiresSignIn: signIn.required,
        }, { subject: updated.id });
      });

      return {
        form: updated,
        ...(publicToken ? { publicUrl: `#/public-forms/${publicToken}` } : {}),
        requiresSignIn: signIn.required,
        signInReasons: signIn.reasons,
      };
    },

    async unpublishForm(
      context: ExecutionContext,
      input: { id: string; status?: "closed" | "draft"; lockRecords?: boolean },
    ): Promise<{ form: FormDefinition; lockedRecords: number }> {
      requireMemberOrAdminService(context, "unpublish forms");
      const existing = await repository.getForm(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, existing);

      const targetStatus = input.status ?? "closed";
      const ts = now();
      const updated: StoredForm = {
        ...existing,
        status: targetStatus,
        publishing: { ...existing.publishing, acceptingResponses: false },
        closedAt: targetStatus === "closed" ? ts : existing.closedAt ?? null,
        version: existing.version + 1,
        updatedAt: ts,
      };

      let lockedRecords = 0;
      if (targetStatus === "closed" && input.lockRecords !== false) {
        lockedRecords = await lockClosedFormRecordsIfNeeded(existing, context);
      }

      await repository.atomically(async (store) => {
        const ok = await store.updateForm(updated, existing.version);
        if (!ok) throw new WorkspaceError("conflict", "Form changed concurrently.");
        await events?.publish(context, formEvents.formUnpublished.type, {
          formId: updated.id,
          status: targetStatus,
          lockedRecords,
        }, { subject: updated.id });
      });

      return { form: updated, lockedRecords };
    },

    async deleteForm(context: ExecutionContext, formId: string): Promise<{ deleted: true; id: string }> {
      requireMemberOrAdminService(context, "delete forms");
      const existing = await repository.getForm(context.workspace, formId);
      if (!existing) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, existing);

      await requireFormDeletion(context, existing);

      await repository.atomically(async (store) => {
        await store.deleteForm(context.workspace, formId);
        await events?.publish(context, formEvents.formDeleted.type, {
          formId: existing.id,
          baseFileId: existing.baseFileId,
        }, { subject: existing.id });
      });
      // Trash the Drive `kind: "form"` catalog entry so deleting a form leaves no orphaned file in Drive.
      if (documents.trash) {
        const trashed = await documents.trash(callerOf(context), existing.fileId).then(() => true, () => false);
        if (!trashed) {
          const ownerId = await resolveBaseOwnerId(existing.workspaceId, existing.fileId, existing.createdBy);
          await documents.trash(callerOf(ownerContextOf(existing.workspaceId, ownerId, context)), existing.fileId).catch(() => undefined);
        }
      }
      return { deleted: true, id: formId };
    },

    async linkSheet(
      context: ExecutionContext,
      input: { id: string; sheetFileId?: string; name?: string },
    ): Promise<{ form: FormDefinition; sheetFileId: string; syncedCount: number }> {
      requireMemberOrAdminService(context, "link spreadsheets to forms");
      const existing = await repository.getForm(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, existing);

      const caller = callerOf(context);
      let sheetFileId = input.sheetFileId;
      if (sheetFileId) {
        const sheet = await documents.find(caller, sheetFileId);
        if (!sheet || sheet.kind !== "sheet") {
          throw new WorkspaceError("not_found", "Target spreadsheet not found or is not a sheet.");
        }
        if (!await documents.allowed(caller, sheetFileId, "edit")) {
          throw new WorkspaceError("forbidden", "Linking a spreadsheet requires edit permission on that spreadsheet.");
        }
      } else {
        const formFile = await documents.entry(context.workspace, existing.fileId);
        const created = await documents.create(caller, {
          id: randomUUID(),
          kind: "sheet",
          name: input.name?.trim() || `${existing.title} (Sheet)`,
          parentId: formFile?.parentId ?? null,
        });
        sheetFileId = created.id;
      }

      const updated: StoredForm = {
        ...existing,
        linkedSheetFileId: sheetFileId,
        version: existing.version + 1,
        updatedAt: now(),
      };

      await repository.atomically(async (store) => {
        const ok = await store.updateForm(updated, existing.version);
        if (!ok) throw new WorkspaceError("conflict", "Form changed while linking spreadsheet.");
        await events?.publish(context, formEvents.formChanged.type, {
          formId: updated.id,
          baseFileId: updated.baseFileId,
          version: updated.version,
          linkedSheetFileId: sheetFileId,
        }, { subject: updated.id });
      });

      await syncLinkedSheetIfConfigured(updated, context);
      const state = await repository.getSheetSyncState(context.workspace, updated.id);
      return { form: updated, sheetFileId, syncedCount: state?.syncedCount ?? 0 };
    },

    async submitResponse(
      context: ExecutionContext,
      input: { formId: string; answers: FormAnswers; respondentInputEmail?: string },
    ): Promise<{
      response: FormResponseView;
      confirmationMessage: string;
      showSubmitAnother: boolean;
      allowEditAfterSubmit: boolean;
    }> {
      const form = await repository.getForm(context.workspace, input.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      if (context.role === "guest" && await checkNoExternalSharingLabel(form.workspaceId, form.baseFileId)) {
        throw new WorkspaceError("forbidden", "This form is restricted from external access by organization sensitivity policy.");
      }
      const canEdit = await documents.allowed(callerOf(context), form.baseFileId, "edit");
      const inAudience = canEdit || await isInPublishedAudience(context, form);
      if (!inAudience) {
        throw new WorkspaceError("forbidden", "You are not in the respondent audience for this form.");
      }
      await ensureClosedNotExpired(form, context);

      if (form.publishing.anonymousInternal) {
        const pol = await effectivePolicy(context.workspace, context.actor.id);
        if (!pol.anonymousAllowed.value) {
          throw new WorkspaceError("forbidden", "Anonymous internal responses are disabled by organization policy.");
        }
      }

      return commitValidatedSubmission({
        form,
        context,
        rawAnswers: input.answers ?? {},
        respondentUserId: form.publishing.anonymousInternal ? null : context.actor.id,
        signingUserId: context.actor.id,
        respondentInputEmail: form.publishing.anonymousInternal ? null : (input.respondentInputEmail?.trim() || null),
        isPublicUnauthenticated: false,
      });
    },

    async getPublicForm(
      publicToken: string,
      clientIp: string,
    ): Promise<RespondentFormView> {
      const ts = now();
      const clientHash = hashClientIp(signingKey(), clientIp);
      assertPreLookupAllowed(
        "public-get",
        clientHash,
        ts,
        "Too many public form requests from your network address. Please wait a minute and try again.",
      );
      const form = await repository.getFormByPublicToken(publicToken);
      if (!form || form.status !== "published" || form.publishing.audience.kind !== "public") {
        recordPublicMiss(clientHash, ts);
        throw new WorkspaceError("not_found", "This public form is unavailable.");
      }
      // Evaluate creator's layered policy & BP30 label; return uniform 404 to prevent token/policy/label enumeration.
      const pol = await effectivePolicy(form.workspaceId, form.createdBy);
      const blockedLabel = await checkNoExternalSharingLabel(form.workspaceId, form.baseFileId);
      if (!pol.publicAllowed.value || blockedLabel) {
        recordPublicMiss(clientHash, ts);
        throw new WorkspaceError("not_found", "This public form is unavailable.");
      }
      const signIn = evaluateSignInRequirement(form);
      if (signIn.required) {
        throw new WorkspaceError("forbidden", "This form requires signing in to respond.", {
          detail: { reason: "sign_in_required", reasons: signIn.reasons },
        });
      }

      await maybePrunePublicState(ts);
      const windowStart = Math.floor(ts / RATE_WINDOW_MS) * RATE_WINDOW_MS;
      const memIpHits = submitRateLimiter.count(`${form.workspaceId}:${form.id}:ip:${clientHash}`, ts);
      const dbIpHits = await repository.getRateLimitCount(form.workspaceId, form.id, `ip:${clientHash}`, windowStart);
      const ipHits = Math.max(memIpHits, dbIpHits);
      const challengeRequired = ipHits >= pol.publicChallengeAfter;
      let challenge: PublicChallengePayload | undefined;
      if (challengeRequired) {
        const chCheck = challengeRateLimiter.checkTwo(
          `${form.workspaceId}:${form.id}:ch-ip:${clientHash}`,
          pol.publicRateLimitPerIpPerMinute,
          `${form.workspaceId}:${form.id}:ch-form`,
          pol.publicRateLimitPerFormPerMinute,
          ts,
        );
        if (chCheck.allowed) {
          const generated = generateLocalChallenge(signingKey(), form.workspaceId, form.id, clientHash, ts);
          await repository.createChallenge({
            workspaceId: form.workspaceId,
            nonce: generated.payload.nonce,
            formId: form.id,
            clientHash,
            expectedAnswer: generated.expectedAnswer,
            expiresAt: generated.payload.expiresAt,
            usedAt: null,
          });
          challenge = generated.payload;
        }
      }

      const aiDisclosure = (await options.aiDisclosure?.()?.summariesFor(form.workspaceId, "forms.form", [form.id]).catch(() => new Map()))?.get(form.id);
      return sanitizeFormForRespondent(form, { challengeRequired, challenge, ...(aiDisclosure?.containsAiGenerated ? { aiDisclosure } : {}) });
    },

    async issuePublicChallenge(publicToken: string, clientIp: string): Promise<PublicChallengePayload> {
      const ts = now();
      const clientHash = hashClientIp(signingKey(), clientIp);
      assertPreLookupAllowed(
        "public-challenge",
        clientHash,
        ts,
        "Too many verification challenge requests. Please wait a minute and try again.",
      );
      const form = await repository.getFormByPublicToken(publicToken);
      if (!form || form.status !== "published" || form.publishing.audience.kind !== "public") {
        recordPublicMiss(clientHash, ts);
        throw new WorkspaceError("not_found", "This public form is unavailable.");
      }
      const pol = await effectivePolicy(form.workspaceId, form.createdBy);
      const blockedLabel = await checkNoExternalSharingLabel(form.workspaceId, form.baseFileId);
      if (!pol.publicAllowed.value || blockedLabel) {
        recordPublicMiss(clientHash, ts);
        throw new WorkspaceError("not_found", "This public form is unavailable.");
      }
      const signIn = evaluateSignInRequirement(form);
      if (signIn.required) {
        throw new WorkspaceError("forbidden", "This form requires signing in to respond.", {
          detail: { reason: "sign_in_required", reasons: signIn.reasons },
        });
      }
      const publicContext: ExecutionContext = {
        workspace: form.workspaceId,
        actor: { id: "anonymous-respondent", name: "Anonymous", kind: "system" },
        scopes: ["write"],
        channel: "http",
        requestId: randomUUID(),
      };
      await ensureClosedNotExpired(form, publicContext);

      await maybePrunePublicState(ts);
      const chCheck = challengeRateLimiter.checkTwo(
        `${form.workspaceId}:${form.id}:ch-ip:${clientHash}`,
        pol.publicRateLimitPerIpPerMinute,
        `${form.workspaceId}:${form.id}:ch-form`,
        pol.publicRateLimitPerFormPerMinute,
        ts,
      );
      if (!chCheck.allowed) {
        throw new WorkspaceError("rate_limited", "Too many verification challenge requests. Please wait a minute and try again.", {
          retryable: true,
          retryAfter: chCheck.retryAfterSeconds,
        });
      }
      const generated = generateLocalChallenge(signingKey(), form.workspaceId, form.id, clientHash, ts);
      await repository.createChallenge({
        workspaceId: form.workspaceId,
        nonce: generated.payload.nonce,
        formId: form.id,
        clientHash,
        expectedAnswer: generated.expectedAnswer,
        expiresAt: generated.payload.expiresAt,
        usedAt: null,
      });
      return generated.payload;
    },

    async submitPublicResponse(input: {
      publicToken: string;
      answers: FormAnswers;
      respondentInputEmail?: string;
      challenge?: PublicChallengeSubmission;
      clientIp: string;
      requestId: string;
    }): Promise<{
      response: FormResponseView;
      confirmationMessage: string;
      showSubmitAnother: boolean;
      allowEditAfterSubmit: boolean;
    }> {
      const ts = now();
      const clientHash = hashClientIp(signingKey(), input.clientIp);
      assertPreLookupAllowed(
        "public-submit",
        clientHash,
        ts,
        "Too many submissions from your network address. Please wait a minute and try again.",
      );
      const form = await repository.getFormByPublicToken(input.publicToken);
      if (!form || form.status !== "published" || form.publishing.audience.kind !== "public") {
        recordPublicMiss(clientHash, ts);
        throw new WorkspaceError("not_found", "This public form is unavailable.");
      }
      const pol = await effectivePolicy(form.workspaceId, form.createdBy);
      const blockedLabel = await checkNoExternalSharingLabel(form.workspaceId, form.baseFileId);
      if (!pol.publicAllowed.value || blockedLabel) {
        recordPublicMiss(clientHash, ts);
        throw new WorkspaceError("not_found", "This public form is unavailable.");
      }
      const signIn = evaluateSignInRequirement(form);
      if (signIn.required) {
        throw new WorkspaceError("forbidden", "This form requires signing in to respond.", {
          detail: { reason: "sign_in_required", reasons: signIn.reasons },
        });
      }

      const publicContext: ExecutionContext = {
        workspace: form.workspaceId,
        actor: { id: "anonymous-respondent", name: "Anonymous", kind: "system" },
        scopes: ["write"],
        channel: "http",
        requestId: input.requestId,
      };
      await ensureClosedNotExpired(form, publicContext);

      // Rate limit checks (bounded atomic LRU in-memory + DB persistence) & local HMAC-verified challenge.
      const windowStart = Math.floor(ts / RATE_WINDOW_MS) * RATE_WINDOW_MS;
      const memIpKey = `${form.workspaceId}:${form.id}:ip:${clientHash}`;
      const memFormKey = `${form.workspaceId}:${form.id}:form:all`;

      // Synchronously reserve in-flight unchallenged count BEFORE any further `await` so concurrent
      // unchallenged bursts cannot race past `publicChallengeAfter`.
      const memIpHits = submitRateLimiter.count(memIpKey, ts);
      const memFormHits = submitRateLimiter.count(memFormKey, ts);
      let priorInflight = 0;
      let reservedInflight = false;
      const releaseInflight = () => {
        if (!reservedInflight) return;
        reservedInflight = false;
        const cur = inflightUnchallenged.get(memIpKey) ?? 0;
        if (cur <= 1) inflightUnchallenged.delete(memIpKey);
        else inflightUnchallenged.set(memIpKey, cur - 1);
      };
      if (!input.challenge) {
        priorInflight = inflightUnchallenged.get(memIpKey) ?? 0;
        inflightUnchallenged.set(memIpKey, priorInflight + 1);
        reservedInflight = true;
      }

      try {
        if (memIpHits >= pol.publicRateLimitPerIpPerMinute) {
          throw new WorkspaceError("rate_limited", "Too many submissions from your network address. Please wait a minute and try again.", {
            retryable: true,
            retryAfter: 60,
          });
        }
        if (memFormHits >= pol.publicRateLimitPerFormPerMinute) {
          throw new WorkspaceError("rate_limited", "This form is receiving too many submissions right now. Please try again shortly.", {
            retryable: true,
            retryAfter: 60,
          });
        }

        await maybePrunePublicState(ts);
        const dbIpHits = await repository.getRateLimitCount(form.workspaceId, form.id, `ip:${clientHash}`, windowStart);
        const dbFormHits = await repository.getRateLimitCount(form.workspaceId, form.id, "form:all", windowStart);
        const freshMemIpHits = submitRateLimiter.count(memIpKey, ts);
        const freshMemFormHits = submitRateLimiter.count(memFormKey, ts);
        const currentIpHits = Math.max(memIpHits + priorInflight, freshMemIpHits, dbIpHits);
        const currentFormHits = Math.max(memFormHits, freshMemFormHits, dbFormHits);

        if (currentIpHits >= pol.publicRateLimitPerIpPerMinute) {
          throw new WorkspaceError("rate_limited", "Too many submissions from your network address. Please wait a minute and try again.", {
            retryable: true,
            retryAfter: 60,
          });
        }
        if (currentFormHits >= pol.publicRateLimitPerFormPerMinute) {
          throw new WorkspaceError("rate_limited", "This form is receiving too many submissions right now. Please try again shortly.", {
            retryable: true,
            retryAfter: 60,
          });
        }

        const issueFreshChallenge = async (reason: "challenge_required" | "challenge_invalid", message: string): Promise<never> => {
          const chCheck = challengeRateLimiter.checkTwo(
            `${form.workspaceId}:${form.id}:ch-ip:${clientHash}`,
            pol.publicRateLimitPerIpPerMinute,
            `${form.workspaceId}:${form.id}:ch-form`,
            pol.publicRateLimitPerFormPerMinute,
            ts,
          );
          if (!chCheck.allowed) {
            throw new WorkspaceError("rate_limited", "Too many verification challenge attempts. Please wait a minute and try again.", {
              retryable: true,
              retryAfter: chCheck.retryAfterSeconds,
            });
          }
          const generated = generateLocalChallenge(signingKey(), form.workspaceId, form.id, clientHash, ts);
          await repository.createChallenge({
            workspaceId: form.workspaceId,
            nonce: generated.payload.nonce,
            formId: form.id,
            clientHash,
            expectedAnswer: generated.expectedAnswer,
            expiresAt: generated.payload.expiresAt,
            usedAt: null,
          });
          throw new WorkspaceError("precondition_failed", message, {
            detail: {
              reason,
              challenge: {
                nonce: generated.payload.nonce,
                prompt: generated.payload.prompt,
                token: generated.payload.token,
                expiresAt: generated.payload.expiresAt,
              },
            },
          });
        };

        if (currentIpHits >= pol.publicChallengeAfter) {
          releaseInflight();
          if (!input.challenge) {
            await issueFreshChallenge("challenge_required", "Complete the verification challenge before submitting again.");
          }
          const sub = input.challenge!;
          const hasValidShape = typeof sub.nonce === "string" && sub.nonce.length > 0
            && typeof sub.token === "string" && sub.token.length > 0
            && typeof sub.answer === "string" && sub.answer.trim().length > 0;
          const storedChallenge = hasValidShape
            ? await repository.getChallenge(form.workspaceId, sub.nonce)
            : undefined;
          const hmacOk = Boolean(
            storedChallenge
            && storedChallenge.formId === form.id
            && storedChallenge.clientHash === clientHash
            && storedChallenge.usedAt === null
            && storedChallenge.expiresAt >= ts
            && verifyChallengeToken(signingKey(), form.workspaceId, form.id, clientHash, storedChallenge.expiresAt, sub),
          );
          if (!hmacOk) {
            await issueFreshChallenge("challenge_invalid", "The verification challenge token or answer was invalid or expired. Try the new challenge.");
          }
          // Atomically consume the single-use challenge nonce in DB (prevents concurrent replay).
          const consumed = await repository.consumeChallenge(
            form.workspaceId,
            sub.nonce,
            form.id,
            clientHash,
            sub.answer,
            ts,
          );
          if (!consumed) {
            await issueFreshChallenge("challenge_invalid", "The verification challenge answer was invalid or expired. Try the new challenge.");
          }
        }

        // Atomically claim the submission rate-limit slot (and hand off from `inflightUnchallenged` synchronously).
        const slot = submitRateLimiter.checkTwo(
          memIpKey,
          pol.publicRateLimitPerIpPerMinute,
          memFormKey,
          pol.publicRateLimitPerFormPerMinute,
          ts,
        );
        releaseInflight();
        if (!slot.allowed) {
          throw new WorkspaceError("rate_limited", slot.bucket === "a"
            ? "Too many submissions from your network address. Please wait a minute and try again."
            : "This form is receiving too many submissions right now. Please try again shortly.", {
            retryable: true,
            retryAfter: slot.retryAfterSeconds,
          });
        }
      } finally {
        releaseInflight();
      }

      await repository.incrementRateLimit(form.workspaceId, form.id, `ip:${clientHash}`, windowStart, ts);
      await repository.incrementRateLimit(form.workspaceId, form.id, "form:all", windowStart, ts);

      return commitValidatedSubmission({
        form,
        context: publicContext,
        rawAnswers: input.answers ?? {},
        respondentUserId: null,
        signingUserId: null,
        respondentInputEmail: input.respondentInputEmail?.trim() || null,
        isPublicUnauthenticated: true,
      });
    },

    async listResponses(
      context: ExecutionContext,
      input: { formId: string; limit?: number; offset?: number },
    ): Promise<{ responses: FormResponseView[]; total: number }> {
      const form = await repository.getForm(context.workspace, input.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      await requireReader(context, form);
      const [rows, total] = await Promise.all([
        repository.listResponses(context.workspace, form.id, { limit: input.limit ?? 100, offset: input.offset ?? 0 }),
        repository.countResponses(context.workspace, form.id),
      ]);
      const userIds = form.publishing.anonymousInternal
        ? []
        : [...new Set(rows.map((r) => r.respondentUserId).filter((id): id is string => Boolean(id)))];
      const people = userIds.length && memberships ? await memberships.people(context.workspace, userIds) : [];
      const peopleById = new Map(people.map((p) => [p.id, { name: p.name, email: p.email }]));
      return {
        responses: rows.map((r) => toResponseView(form, r, peopleById)),
        total,
      };
    },

    async getResponse(context: ExecutionContext, responseId: string): Promise<FormResponseView> {
      const stored = await repository.getResponse(context.workspace, responseId);
      if (!stored) throw new WorkspaceError("not_found", "Response not found.");
      const form = await repository.getForm(context.workspace, stored.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");

      const canReadTable = await documents.allowed(callerOf(context), form.baseFileId, "read");
      if (canReadTable) {
        const people = !form.publishing.anonymousInternal && stored.respondentUserId && memberships
          ? await memberships.people(context.workspace, [stored.respondentUserId])
          : [];
        const peopleById = new Map(people.map((p) => [p.id, { name: p.name, email: p.email }]));
        return toResponseView(form, stored, peopleById);
      }

      // Respondent of ONE response: signed-in user may view their own non-anonymous response ONLY!
      if (!form.publishing.anonymousInternal && stored.respondentUserId && stored.respondentUserId === context.actor.id) {
        const view = toResponseView(form, stored);
        return sanitizeResponseForRespondent(form, view);
      }

      throw new WorkspaceError("forbidden", "You do not have permission to view this response.");
    },

    async myResponses(context: ExecutionContext, formId: string): Promise<FormResponseView[]> {
      const form = await repository.getForm(context.workspace, formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      if (form.publishing.anonymousInternal) return [];
      const rows = await repository.listResponsesByRespondent(context.workspace, form.id, context.actor.id);
      return rows.map((r) => sanitizeResponseForRespondent(form, toResponseView(form, r)));
    },

    async updateOwnResponse(
      context: ExecutionContext,
      input: { responseId: string; answers: FormAnswers; respondentInputEmail?: string },
    ): Promise<FormResponseView> {
      const stored = await repository.getResponse(context.workspace, input.responseId);
      if (!stored) throw new WorkspaceError("not_found", "Response not found.");
      const form = await repository.getForm(context.workspace, stored.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");

      if (form.publishing.anonymousInternal || stored.respondentUserId !== context.actor.id) {
        throw new WorkspaceError("forbidden", "You may only edit your own non-anonymous response.");
      }
      if (!form.publishing.allowEditAfterSubmit) {
        throw new WorkspaceError("forbidden", "Editing responses after submission is disabled on this form.");
      }
      if (
        stored.recordLocked
        || stored.gradeStatus === "graded"
        || stored.gradeStatus === "released"
        || Object.keys(stored.manualGrades).length > 0
      ) {
        throw new WorkspaceError("forbidden", "This response is graded or locked read-only and can no longer be edited.");
      }
      await ensureClosedNotExpired(form, context);

      const nextInputEmail = input.respondentInputEmail !== undefined
        ? (input.respondentInputEmail.trim() || null)
        : stored.respondentInputEmail;
      if (form.publishing.collectIdentity === "respondent_input" && !form.publishing.anonymousInternal) {
        if (!nextInputEmail || !EMAIL_RE.test(nextInputEmail)) {
          throw new WorkspaceError("invalid_input", "A valid email address is required by this form.");
        }
      } else if (nextInputEmail && !EMAIL_RE.test(nextInputEmail)) {
        throw new WorkspaceError("invalid_input", "A valid email address is required.");
      }

      const path = evaluateFormPath(form, input.answers ?? {});
      if (path.cycleDetected || !path.completed) {
        throw new WorkspaceError("invalid_input", "Form section branching contains an invalid loop.");
      }
      const { normalized, issues } = validateAllReachableAnswers(form, path.reachableQuestionIds, input.answers ?? {}, context.localization?.uiLocale);
      if (issues.length) {
        throw new WorkspaceError("invalid_input", issues.map((i) => i.message).join(" "), {
          detail: { issues: issues.map((i) => ({ ...(i.questionId ? { questionId: i.questionId } : {}), message: i.message })) },
        });
      }
      const uploadIds = await verifyDirectoryAndUploadAnswers(form, context, normalized, stored.id);

      const valuesByFieldId: Record<string, unknown> = {};
      for (const q of form.questions) {
        if (!q.baseFieldId) continue;
        valuesByFieldId[q.baseFieldId] = path.reachableQuestionIds.has(q.id)
          ? formatAnswerForTable(q, normalized[q.id] ?? null)
          : null;
      }
      const ownerId = await resolveBaseOwnerId(form.workspaceId, form.baseFileId, form.createdBy);
      await officeForms.writeRecordScoped({
        workspace: form.workspaceId,
        baseFileId: form.baseFileId,
        tableId: form.tableId,
        ownerId,
        recordId: stored.baseRecordId,
        linkedFields: linkedFields(form),
        valuesByFieldId,
        context,
      }).catch((error) => fieldError(context, error));

      const ts = now();
      const grade = gradeQuizResponse(form, normalized, stored.manualGrades, path.reachableQuestionIds);
      const updated: StoredFormResponse = {
        ...stored,
        answers: normalized,
        respondentInputEmail: nextInputEmail,
        scoreEarned: form.quizConfig.enabled ? grade.scoreEarned : null,
        scorePossible: form.quizConfig.enabled ? grade.scorePossible : null,
        gradeStatus: form.quizConfig.enabled ? grade.gradeStatus : "none",
        gradeReleasedAt: form.quizConfig.enabled && grade.gradeStatus === "released" ? ts : null,
        version: stored.version + 1,
        updatedAt: ts,
      };

      await repository.atomically(async (store) => {
        const ok = await store.updateResponse(updated, stored.version);
        if (!ok) throw new WorkspaceError("conflict", "Response was updated concurrently.");
        if (uploadIds.length) {
          await store.linkUploadsToResponse(form.workspaceId, form.id, uploadIds, updated.id);
        }
        await events?.publish(context, formEvents.responseChanged.type, {
          formId: form.id,
          responseId: updated.id,
          baseRecordId: updated.baseRecordId,
          version: updated.version,
        }, { subject: updated.id });
      });

      await syncLinkedSheetIfConfigured(form, context);
      return sanitizeResponseForRespondent(form, toResponseView(form, updated));
    },

    async deleteResponse(context: ExecutionContext, responseId: string): Promise<{ deleted: true; id: string }> {
      const stored = await repository.getResponse(context.workspace, responseId);
      if (!stored) throw new WorkspaceError("not_found", "Response not found.");
      const form = await repository.getForm(context.workspace, stored.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, form);
      await requireResponseDeletion(context, form, stored);

      const ownerId = await resolveBaseOwnerId(form.workspaceId, form.baseFileId, form.createdBy);
      await officeForms.deleteRecordScoped({
        workspace: form.workspaceId,
        baseFileId: form.baseFileId,
        tableId: form.tableId,
        ownerId,
        recordId: stored.baseRecordId,
        context,
      });

      await repository.atomically(async (store) => {
        await store.deleteResponse(context.workspace, responseId);
        await events?.publish(context, formEvents.responseDeleted.type, {
          formId: form.id,
          responseId: stored.id,
          baseRecordId: stored.baseRecordId,
        }, { subject: stored.id });
      });

      await syncLinkedSheetIfConfigured(form, context);
      return { deleted: true, id: responseId };
    },

    async sweepRetention(
      workspaceId: string,
      atMs = now(),
    ): Promise<{ inspected: number; preserved: number; purged: number }> {
      const retentionPort = options.retention?.();
      if (!retentionPort) {
        // Fail closed: never purge responses when BP21 retention / legal holds service is unavailable.
        return { inspected: 0, preserved: 0, purged: 0 };
      }
      const sysContext: ExecutionContext = {
        workspace: workspaceId,
        role: "admin",
        actor: SYSTEM_ACTOR,
        scopes: ["read", "write"],
        channel: "automation",
        requestId: randomUUID(),
      };
      const allForms = await repository.listForms(workspaceId);
      let inspected = 0;
      let preserved = 0;
      let purged = 0;

      for (const form of allForms) {
        const pol = await effectivePolicy(workspaceId, form.createdBy);
        const days = Math.max(1, pol.retentionDefaultDays.value);
        const cutoff = atMs - days * 86_400_000;
        const responses: StoredFormResponse[] = [];
        for (let offset = 0; ; offset += 500) {
          const batch = await repository.listResponses(workspaceId, form.id, { limit: 500, offset });
          responses.push(...batch);
          if (batch.length < 500) break;
        }
        const expired = responses.filter((r) => r.createdAt <= cutoff);
        if (!expired.length) continue;

        const ownerId = await resolveBaseOwnerId(form.workspaceId, form.baseFileId, form.createdBy);
        let formPurged = false;
        for (const r of expired) {
          inspected += 1;
          const decision = await retentionPort.canDeleteByPolicy(sysContext, {
            app: "forms",
            resourceId: r.id,
            containerId: form.id,
            ...(r.respondentUserId ? { userIds: [r.respondentUserId] } : {}),
            createdAt: r.createdAt,
            asOf: atMs,
          });
          if (!decision.allowed) {
            preserved += 1;
            continue;
          }
          const wasLocked = r.recordLocked;
          if (wasLocked) {
            // Unlock in the authoritative Forms repository BEFORE deleting from the Base smart table so BASE_RECORD_LOCKS allows the purge.
            await repository.markResponsesLocked(workspaceId, form.id, [r.id], false, atMs);
            const ownerCaller = callerOf(ownerContextOf(form.workspaceId, ownerId, sysContext));
            await officeForms.setRecordsReadOnly(ownerCaller, form.baseFileId, form.tableId, [r.baseRecordId], false).catch(() => undefined);
          }
          try {
            await officeForms.deleteRecordScoped({
              workspace: form.workspaceId,
              baseFileId: form.baseFileId,
              tableId: form.tableId,
              ownerId,
              recordId: r.baseRecordId,
              context: sysContext,
            });
          } catch {
            // Never delete the DB row or record a policy deletion if the Base smart table record could not be removed
            // (otherwise expired PII would remain orphaned in the smart table). Restore the lock state and retry on the next sweep.
            if (wasLocked) {
              await repository.markResponsesLocked(workspaceId, form.id, [r.id], true, atMs).catch(() => undefined);
              const ownerCaller = callerOf(ownerContextOf(form.workspaceId, ownerId, sysContext));
              await officeForms.setRecordsReadOnly(ownerCaller, form.baseFileId, form.tableId, [r.baseRecordId], true).catch(() => undefined);
            }
            preserved += 1;
            continue;
          }

          await repository.atomically(async (store) => {
            await store.deleteResponse(workspaceId, r.id);
            await events?.publish(sysContext, formEvents.responseDeleted.type, {
              formId: form.id,
              responseId: r.id,
              baseRecordId: r.baseRecordId,
            }, { subject: r.id });
          });

          await retentionPort.recordPolicyDeletion(sysContext, {
            app: "forms",
            resourceType: FORM_RESPONSE_RESOURCE_TYPE,
            resourceId: r.id,
            count: 1,
          }).catch(() => undefined);
          purged += 1;
          formPurged = true;
        }
        if (formPurged) {
          await syncLinkedSheetIfConfigured(form, sysContext).catch(() => undefined);
        }
      }
      return { inspected, preserved, purged };
    },

    async getSummary(context: ExecutionContext, formId: string): Promise<FormResponseSummary> {
      const form = await repository.getForm(context.workspace, formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      await requireReader(context, form);
      const rows = await repository.listResponses(context.workspace, form.id);
      return computeFormSummary(form, rows.map((r) => toResponseView(form, r)));
    },

    async gradeQuiz(
      context: ExecutionContext,
      input: {
        responseId: string;
        grades: Record<string, { points: number; feedback?: string }>;
        releaseNow?: boolean;
      },
    ): Promise<FormResponseView> {
      requireMemberOrAdminService(context, "grade quiz responses");
      const stored = await repository.getResponse(context.workspace, input.responseId);
      if (!stored) throw new WorkspaceError("not_found", "Response not found.");
      const form = await repository.getForm(context.workspace, stored.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, form);
      if (!form.quizConfig.enabled) {
        throw new WorkspaceError("invalid_input", "This form is not configured as a quiz.");
      }

      const ts = now();
      const mergedManual: Record<string, ManualQuestionGrade> = { ...stored.manualGrades };
      for (const [qid, g] of Object.entries(input.grades ?? {})) {
        const q = form.questions.find((item) => item.id === qid);
        if (!q) throw new WorkspaceError("invalid_input", `Unknown question id "${qid}".`);
        const maxPts = q.quiz?.points ?? 0;
        if (!Number.isFinite(g.points) || g.points < 0 || g.points > maxPts) {
          throw new WorkspaceError("invalid_input", `Points for "${q.title}" must be between 0 and ${maxPts}.`);
        }
        mergedManual[qid] = {
          points: Math.round(g.points * 100) / 100,
          ...(g.feedback !== undefined ? { feedback: g.feedback } : {}),
          gradedBy: context.actor.id,
          gradedAt: ts,
        };
      }

      const path = evaluateFormPath(form, stored.answers);
      const computed = gradeQuizResponse(form, stored.answers, mergedManual, path.reachableQuestionIds);
      const shouldRelease = Boolean(input.releaseNow) || (form.quizConfig.releaseMode === "immediately" && !computed.hasManualPending);
      const nextGradeStatus = shouldRelease ? "released" : (computed.hasManualPending ? "pending_review" : "graded");

      // Lock the response record read-only via Univer Bases record permissions (C.3).
      let locked = stored.recordLocked;
      if (form.quizConfig.lockRecordsOnGrade !== false) {
        await officeForms.setRecordsReadOnly(callerOf(context), form.baseFileId, form.tableId, [stored.baseRecordId], true);
        locked = true;
      }

      const updated: StoredFormResponse = {
        ...stored,
        manualGrades: mergedManual,
        scoreEarned: computed.scoreEarned,
        scorePossible: computed.scorePossible,
        gradeStatus: nextGradeStatus,
        gradeReleasedAt: shouldRelease ? ts : stored.gradeReleasedAt,
        recordLocked: locked,
        version: stored.version + 1,
        updatedAt: ts,
      };

      await repository.atomically(async (store) => {
        const ok = await store.updateResponse(updated, stored.version);
        if (!ok) throw new WorkspaceError("conflict", "Response changed while grading.");
        await events?.publish(context, formEvents.quizGraded.type, {
          formId: form.id,
          responseId: updated.id,
          gradeStatus: updated.gradeStatus,
          scoreEarned: computed.scoreEarned,
          scorePossible: computed.scorePossible,
          released: shouldRelease,
        }, { subject: updated.id });
        if (shouldRelease && updated.respondentUserId && notifications) {
          await notifications.notify(context, {
            recipients: [updated.respondentUserId],
            app: "forms",
            category: "quiz_grade",
            key: `forms:grade:${updated.id}:${updated.version}`,
            title: { id: "forms.notify.gradeReleased.title", params: { title: form.title } },
            body: { id: "forms.notify.gradeReleased.body", params: { score: String(computed.scoreEarned), possible: String(computed.scorePossible) } },
            link: `#/forms/${form.id}/responses/${updated.id}`,
            actor: context.actor.id,
          });
        }
      });

      await syncLinkedSheetIfConfigured(form, context);
      return toResponseView(form, updated);
    },

    async releaseQuizGrades(
      context: ExecutionContext,
      input: { formId: string; responseIds?: string[] },
    ): Promise<{ releasedCount: number; responseIds: string[] }> {
      requireMemberOrAdminService(context, "release quiz grades");
      const form = await repository.getForm(context.workspace, input.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, form);
      if (!form.quizConfig.enabled) {
        throw new WorkspaceError("invalid_input", "This form is not configured as a quiz.");
      }

      const all = await repository.listResponses(context.workspace, form.id);
      const targets = input.responseIds?.length
        ? all.filter((r) => input.responseIds!.includes(r.id))
        : all.filter((r) => r.gradeStatus !== "released");

      if (!targets.length) return { releasedCount: 0, responseIds: [] };

      const ts = now();
      if (form.quizConfig.lockRecordsOnGrade !== false) {
        await officeForms.setRecordsReadOnly(
          callerOf(context),
          form.baseFileId,
          form.tableId,
          targets.map((r) => r.baseRecordId),
          true,
        );
      }

      const releasedIds: string[] = [];
      await repository.atomically(async (store) => {
        for (const r of targets) {
          const updated: StoredFormResponse = {
            ...r,
            gradeStatus: "released",
            gradeReleasedAt: ts,
            recordLocked: form.quizConfig.lockRecordsOnGrade !== false ? true : r.recordLocked,
            version: r.version + 1,
            updatedAt: ts,
          };
          const ok = await store.updateResponse(updated, r.version);
          if (!ok) continue;
          releasedIds.push(updated.id);
          await events?.publish(context, formEvents.quizGraded.type, {
            formId: form.id,
            responseId: updated.id,
            gradeStatus: "released",
            scoreEarned: updated.scoreEarned ?? 0,
            scorePossible: updated.scorePossible ?? 0,
            released: true,
          }, { subject: updated.id });
          if (updated.respondentUserId && notifications) {
            await notifications.notify(context, {
              recipients: [updated.respondentUserId],
              app: "forms",
              category: "quiz_grade",
              key: `forms:grade:${updated.id}:released`,
              title: { id: "forms.notify.gradeReleased.title", params: { title: form.title } },
              body: { id: "forms.notify.gradeReleased.body", params: { score: String(updated.scoreEarned ?? 0), possible: String(updated.scorePossible ?? 0) } },
              link: `#/forms/${form.id}/responses/${updated.id}`,
              actor: context.actor.id,
            });
          }
        }
      });

      await syncLinkedSheetIfConfigured(form, context);
      return { releasedCount: releasedIds.length, responseIds: releasedIds };
    },

    async uploadFormFile(
      context: ExecutionContext,
      input: { formId: string; questionId: string; fileName: string; mediaType: string; bytes: Uint8Array },
    ): Promise<FileUploadAnswerItem> {
      const form = await repository.getForm(context.workspace, input.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      if (context.role === "guest" && await checkNoExternalSharingLabel(form.workspaceId, form.baseFileId)) {
        throw new WorkspaceError("forbidden", "This form is restricted from external access by organization sensitivity policy.");
      }
      const canEdit = await documents.allowed(callerOf(context), form.baseFileId, "edit");
      const inAudience = canEdit || await isInPublishedAudience(context, form);
      if (!inAudience) {
        throw new WorkspaceError("forbidden", "You are not allowed to upload files for this form.");
      }
      await ensureClosedNotExpired(form, context);

      const question = form.questions.find((q) => q.id === input.questionId && q.type === "file_upload");
      if (!question) {
        throw new WorkspaceError("invalid_input", "The target question does not accept file uploads.");
      }

      const pol = await effectivePolicy(context.workspace, context.actor.id);
      if (context.role === "guest" && !pol.externalUploadsAllowed.value) {
        throw new WorkspaceError("forbidden", "External/guest file uploads on forms are disabled by organization policy.");
      }

      const questionLimitBytes = question.validation?.maxFileSizeMb
        ? question.validation.maxFileSizeMb * 1024 * 1024
        : MAX_UPLOAD_HARD_CAP;
      const limit = Math.min(pol.uploadMaxBytes.value, questionLimitBytes, MAX_UPLOAD_HARD_CAP);
      if (input.bytes.byteLength === 0) {
        throw new WorkspaceError("invalid_input", "Uploaded file cannot be empty.");
      }
      if (input.bytes.byteLength > limit) {
        throw new WorkspaceError("invalid_input", `File exceeds maximum allowed size (${Math.max(1, Math.floor(limit / 1048576))} MB).`);
      }

      const cleanName = validateUploadFileName(input.fileName);
      const safeMediaType = sanitizeUploadMediaType(input.mediaType);
      if (question.validation?.allowedExtensions?.length) {
        const ext = cleanName.split(".").pop()?.toLowerCase() ?? "";
        const allowed = question.validation.allowedExtensions.map((e) => e.toLowerCase().replace(/^\./, ""));
        if (!allowed.includes(ext)) {
          throw new WorkspaceError("invalid_input", `File extension .${ext} is not allowed. Allowed: ${allowed.join(", ")}.`);
        }
      }

      // Run deployment malware scanner port + built-in EICAR guard (BP56 C.3).
      let scanStatus: "clean" | "skipped" = "skipped";
      if (malwareScanner) {
        const scan = await malwareScanner.scan(input.bytes, {
          workspace: context.workspace,
          fileName: cleanName,
          mediaType: safeMediaType,
          sizeBytes: input.bytes.byteLength,
        });
        if (!scan.clean) {
          throw new WorkspaceError("forbidden", `File upload rejected by malware scanner${scan.threat ? ` (${scan.threat})` : ""}.`, {
            detail: { reason: "malware_detected", ...(scan.threat ? { threat: scan.threat } : {}) },
          });
        }
        scanStatus = "clean";
      } else if (detectEicarSignature(input.bytes)) {
        throw new WorkspaceError("forbidden", "File upload rejected: malware test signature (EICAR) detected.", {
          detail: { reason: "malware_detected", threat: "EICAR-Test-Signature" },
        });
      }

      if (!documents.putUpload) {
        throw new WorkspaceError("unavailable", "Drive direct upload port is unavailable.");
      }

      // Store uploaded file inside a dedicated Drive folder owned by the human form owner (never a Shared Drive ID).
      const ownerId = await resolveBaseOwnerId(form.workspaceId, form.baseFileId, form.createdBy);
      const ownerCaller = callerOf(ownerContextOf(form.workspaceId, ownerId, context));
      const folderId = await ensureUploadFolder(form, ownerCaller);

      const driveFile = await documents.putUpload(
        ownerCaller,
        { name: cleanName, parentId: folderId, mediaType: safeMediaType },
        input.bytes,
        { maxBytes: limit },
      );

      const uploadId = randomUUID();
      const uploadedBy = await uploaderTagFor(form, context.actor.id);
      await repository.createUpload({
        id: uploadId,
        workspaceId: form.workspaceId,
        formId: form.id,
        responseId: null,
        questionId: question.id,
        driveFileId: driveFile.id,
        fileName: driveFile.name,
        mediaType: safeMediaType,
        sizeBytes: input.bytes.byteLength,
        scanStatus,
        uploadedBy,
        createdAt: now(),
      });

      return {
        uploadId,
        driveFileId: driveFile.id,
        fileName: driveFile.name,
        mediaType: safeMediaType,
        sizeBytes: input.bytes.byteLength,
      };
    },

    async aiDraft(context: ExecutionContext, input: { prompt: string; quiz?: boolean; language?: string; create?: boolean; folder?: string | null }) {
      requireMemberOrAdminService(context, "use AI form drafting");
      const drafted = await draftFormWithModel(models, context, input);
      if (input.create) {
        const created = await this.createForm(context, {
          title: drafted.title,
          fromAiDraft: true,
          description: drafted.description,
          folder: input.folder,
          sections: drafted.sections,
          questions: drafted.questions,
          postSubmit: { confirmationMessage: starterDefaults(input.language ?? context.localization?.uiLocale).confirmation },
          ...(drafted.isQuiz ? { quizConfig: { enabled: true, releaseMode: "after_review" } } : {}),
        });
        return { draft: drafted, form: created };
      }
      return { draft: drafted };
    },

    async aiSuggest(context: ExecutionContext, input: { formId: string; questionId?: string; goal?: string }) {
      requireMemberOrAdminService(context, "use AI question suggestions");
      const form = await repository.getForm(context.workspace, input.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, form);
      if (input.questionId) {
        const options = await suggestOptionsWithModel(models, context, form, input.questionId, input.goal);
        return { formId: form.id, questions: [], options };
      }
      const questions = await suggestQuestionsWithModel(models, context, form, input.goal);
      return { formId: form.id, questions };
    },

    async aiSummarize(context: ExecutionContext, input: { formId: string }) {
      requireMemberOrAdminService(context, "use AI response summarization");
      const form = await repository.getForm(context.workspace, input.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      await requireReader(context, form);
      const rows = await repository.listResponses(context.workspace, form.id);
      const summary = await summarizeResponsesWithModel(models, context, form, rows.map((r) => toResponseView(form, r)));
      return { formId: form.id, totalResponses: rows.length, ...summary };
    },
  };

  async function verifyDirectoryAndUploadAnswers(
    form: StoredForm,
    context: ExecutionContext,
    normalized: FormAnswers,
    currentResponseId?: string,
  ): Promise<string[]> {
    const linkedUploadIds: string[] = [];
    let expectedUploader: string | undefined;
    for (const q of form.questions) {
      const val = normalized[q.id];
      if (val === undefined || val === null) continue;
      if (q.type === "person" && typeof val === "string" && memberships?.membership) {
        const member = await memberships.membership(form.workspaceId, val);
        if (!member || member.state !== "active") {
          throw new WorkspaceError("invalid_input", `"${q.title}" references unknown or inactive member "${val}".`);
        }
      }
      if (q.type === "department" && typeof val === "string" && memberships?.departmentExists) {
        const exists = await memberships.departmentExists(form.workspaceId, val);
        if (!exists) {
          throw new WorkspaceError("invalid_input", `"${q.title}" references unknown department "${val}".`);
        }
      }
      if (q.type === "file_upload" && Array.isArray(val)) {
        if (expectedUploader === undefined) {
          expectedUploader = await uploaderTagFor(form, context.actor.id);
        }
        const seen = new Set<string>();
        const authoritative: FileUploadAnswerItem[] = [];
        for (const item of val as FileUploadAnswerItem[]) {
          if (seen.has(item.uploadId)) {
            throw new WorkspaceError("invalid_input", `"${q.title}" contains a duplicate file upload reference.`);
          }
          seen.add(item.uploadId);
          const uploadRec = await repository.getUpload(form.workspaceId, item.uploadId);
          const ownedByCaller = uploadRec?.uploadedBy === expectedUploader;
          const unboundOrSameResponse = uploadRec?.responseId === null
            || (currentResponseId !== undefined && uploadRec?.responseId === currentResponseId);
          if (
            !uploadRec
            || uploadRec.formId !== form.id
            || uploadRec.questionId !== q.id
            || uploadRec.driveFileId !== item.driveFileId
            || !ownedByCaller
            || !unboundOrSameResponse
            || uploadRec.scanStatus === "rejected"
          ) {
            throw new WorkspaceError("invalid_input", `"${q.title}" references an unverified or unauthorized file upload.`);
          }
          // Replace client-supplied file metadata with authoritative server-verified upload metadata.
          authoritative.push({
            uploadId: uploadRec.id,
            driveFileId: uploadRec.driveFileId,
            fileName: uploadRec.fileName,
            mediaType: uploadRec.mediaType,
            sizeBytes: uploadRec.sizeBytes,
          });
          linkedUploadIds.push(uploadRec.id);
        }
        normalized[q.id] = authoritative;
      }
    }
    return linkedUploadIds;
  }

  async function commitValidatedSubmission(params: {
    form: StoredForm;
    context: ExecutionContext;
    rawAnswers: FormAnswers;
    respondentUserId: string | null;
    signingUserId: string | null;
    respondentInputEmail: string | null;
    isPublicUnauthenticated: boolean;
  }): Promise<{
    response: FormResponseView;
    confirmationMessage: string;
    showSubmitAnother: boolean;
    allowEditAfterSubmit: boolean;
  }> {
    const { form, context, rawAnswers, respondentUserId, signingUserId, respondentInputEmail, isPublicUnauthenticated } = params;
    const isAnonymous = form.publishing.anonymousInternal || isPublicUnauthenticated;
    const publishContext = isAnonymous ? anonymizedContext(context) : context;

    if (form.publishing.collectIdentity === "respondent_input" && !form.publishing.anonymousInternal) {
      if (!respondentInputEmail || !EMAIL_RE.test(respondentInputEmail)) {
        throw new WorkspaceError("invalid_input", "A valid email address is required by this form.");
      }
    } else if (respondentInputEmail && !EMAIL_RE.test(respondentInputEmail)) {
      throw new WorkspaceError("invalid_input", "A valid email address is required.");
    }

    // 1. Simulate conditional section branching and validate ONLY reachable visible fields!
    const path = evaluateFormPath(form, rawAnswers);
    if (path.cycleDetected || !path.completed) {
      throw new WorkspaceError("invalid_input", "This form has an invalid section branching cycle.");
    }
    const { normalized, issues } = validateAllReachableAnswers(form, path.reachableQuestionIds, rawAnswers, context.localization?.uiLocale);
    if (issues.length) {
      throw new WorkspaceError("invalid_input", issues.map((i) => i.message).join(" "), {
        detail: { issues: issues.map((i) => ({ ...(i.questionId ? { questionId: i.questionId } : {}), message: i.message })) },
      });
    }
    const uploadIds = await verifyDirectoryAndUploadAnswers(form, context, normalized);

    // 2. Compute one-response dedup hash BEFORE writing to smart table!
    let dedupHash: string | null = null;
    if (form.publishing.limitOneResponse) {
      if (!signingUserId || isPublicUnauthenticated) {
        throw new WorkspaceError("forbidden", "Sign-in is required for forms limited to one response per person.");
      }
      if (form.publishing.anonymousInternal) {
        const key = await ensureDedupKey(form.workspaceId, form.id);
        dedupHash = createHmac("sha256", key).update(`${form.workspaceId}:${form.id}:${signingUserId}`).digest("hex");
      } else {
        dedupHash = `user:${signingUserId}`;
      }
      if (await repository.hasResponseByDedupHash(form.workspaceId, form.id, dedupHash)) {
        throw new WorkspaceError("conflict", "You have already submitted a response to this form.");
      }
    }

    // 3. Prepare scoped write-only Base record values (ONLY visible reachable form fields).
    const valuesByFieldId: Record<string, unknown> = {};
    for (const q of form.questions) {
      if (!q.baseFieldId || !path.reachableQuestionIds.has(q.id)) continue;
      if (normalized[q.id] !== undefined) {
        valuesByFieldId[q.baseFieldId] = formatAnswerForTable(q, normalized[q.id]);
      }
    }

    const ownerId = await resolveBaseOwnerId(form.workspaceId, form.baseFileId, form.createdBy);
    const written = await officeForms.writeRecordScoped({
      workspace: form.workspaceId,
      baseFileId: form.baseFileId,
      tableId: form.tableId,
      ownerId,
      linkedFields: linkedFields(form),
      valuesByFieldId,
      context: publishContext,
    }).catch((error) => fieldError(context, error));

    // 4. Auto-grade quiz if enabled; defer Bases record lock until AFTER atomic commit succeeds
    // so concurrent dedup/maxResponses rollbacks can delete the extra Base record cleanly (no locked orphans).
    const ts = now();
    const grade = gradeQuizResponse(form, normalized, {}, path.reachableQuestionIds);
    const shouldLockRecord = form.quizConfig.enabled && grade.gradeStatus === "released" && form.quizConfig.lockRecordsOnGrade !== false;

    const responseId = randomUUID();
    const stored: StoredFormResponse = {
      id: responseId,
      workspaceId: form.workspaceId,
      formId: form.id,
      baseRecordId: written.recordId,
      respondentUserId,
      dedupHash,
      respondentInputEmail,
      scoreEarned: form.quizConfig.enabled ? grade.scoreEarned : null,
      scorePossible: form.quizConfig.enabled ? grade.scorePossible : null,
      gradeStatus: form.quizConfig.enabled ? grade.gradeStatus : "none",
      gradeReleasedAt: form.quizConfig.enabled && grade.gradeStatus === "released" ? ts : null,
      manualGrades: {},
      answers: normalized,
      recordLocked: shouldLockRecord,
      version: 1,
      createdAt: ts,
      updatedAt: ts,
    };

    const commitOutcome = await repository.atomically<"ok" | "duplicate" | "max_responses">(async (store) => {
      if (form.publishing.maxResponses && form.publishing.maxResponses > 0) {
        const currentCount = await store.countResponses(form.workspaceId, form.id);
        if (currentCount >= form.publishing.maxResponses) {
          return "max_responses";
        }
      }
      const inserted = await store.createResponse(stored);
      if (!inserted) return "duplicate";
      if (uploadIds.length) {
        await store.linkUploadsToResponse(form.workspaceId, form.id, uploadIds, stored.id);
      }
      await events?.publish(publishContext, formEvents.responseSubmitted.type, {
        formId: form.id,
        responseId: stored.id,
        baseFileId: form.baseFileId,
        baseRecordId: stored.baseRecordId,
        anonymous: isAnonymous,
        gradeStatus: stored.gradeStatus,
      }, { subject: stored.id });

      // Owner notifications on submit (anonymized context ensures anonymous forms never leak actorid!).
      if (form.publishing.notifyOwners && notifications && form.createdBy && form.createdBy !== respondentUserId) {
        await notifications.notify(publishContext, {
          recipients: [form.createdBy],
          app: "forms",
          category: "response",
          key: `forms:response:${stored.id}`,
          title: { id: "forms.notify.newResponse.title", params: { title: form.title } },
          body: { id: "forms.notify.newResponse.body", params: { title: form.title } },
          link: `#/forms/${form.id}/responses`,
        });
      }
      // Post-submit copy notification to signed-in non-anonymous respondent.
      if (form.postSubmit.sendCopyToRespondent && respondentUserId && notifications) {
        await notifications.notify(context, {
          recipients: [respondentUserId],
          app: "forms",
          category: "response_copy",
          key: `forms:copy:${stored.id}`,
          title: { id: "forms.notify.responseCopy.title", params: { title: form.title } },
          body: { id: "forms.notify.responseCopy.body", params: { title: form.title } },
          link: `#/forms/${form.id}/responses/${stored.id}`,
        });
      }
      return "ok";
    });

    if (commitOutcome !== "ok") {
      // Compensate concurrent duplicate or maxResponses overshoot by removing the Base record.
      await officeForms.deleteRecordScoped({
        workspace: form.workspaceId,
        baseFileId: form.baseFileId,
        tableId: form.tableId,
        ownerId,
        recordId: written.recordId,
        context: publishContext,
      }).catch(() => undefined);
      if (commitOutcome === "max_responses") {
        await lockClosedFormRecordsIfNeeded(form, publishContext).catch(() => undefined);
        throw new WorkspaceError("forbidden", "This form has reached its maximum number of responses.");
      }
      throw new WorkspaceError("conflict", "You have already submitted a response to this form.");
    }

    if (shouldLockRecord) {
      const ownerCaller = callerOf(ownerContextOf(form.workspaceId, ownerId, publishContext));
      await officeForms.setRecordsReadOnly(ownerCaller, form.baseFileId, form.tableId, [written.recordId], true).catch(() => undefined);
    }

    await syncLinkedSheetIfConfigured(form, publishContext);

    return {
      response: sanitizeResponseForRespondent(form, toResponseView(form, stored), { isPublic: isPublicUnauthenticated }),
      confirmationMessage: form.postSubmit.confirmationMessage,
      showSubmitAnother: form.postSubmit.showSubmitAnother && !form.publishing.limitOneResponse,
      allowEditAfterSubmit: form.publishing.allowEditAfterSubmit && !form.publishing.anonymousInternal && !shouldLockRecord,
    };
  }
}

export type FormsService = ReturnType<typeof createFormsService>;
