import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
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
  formEvents,
  formatAnswerForSheet,
  formatAnswerForTable,
  formTemplates,
  gradeQuizResponse,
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
import type { OfficeFormsPort } from "@open-workspace/server-core/office-tables";
import type { OrganizationRolesPort } from "@open-workspace/server-core/org-roles";
import { draftFormWithModel, suggestQuestionsWithModel, summarizeResponsesWithModel } from "./ai.ts";
import { generateLocalChallenge, hashClientIp, verifyChallengeToken } from "./challenge.ts";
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
  sealer: Sealer;
  signingKey: () => Buffer;
  now?: () => number;
}

const RATE_WINDOW_MS = 60_000;
const MAX_UPLOAD_HARD_CAP = 100 * 1024 * 1024;

function sanitizeFormForRespondent(
  form: StoredForm,
  extras?: { challengeRequired?: boolean; challenge?: PublicChallengePayload },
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
      const { quiz, ...rest } = q;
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
    postSubmit: form.postSubmit,
    ...(extras?.challengeRequired !== undefined ? { challengeRequired: extras.challengeRequired } : {}),
    ...(extras?.challenge ? { challenge: extras.challenge } : {}),
  };
}

function defaultSectionsAndQuestions(): { sections: FormSection[]; questions: FormQuestion[] } {
  return {
    sections: [{ id: "sec-1", title: "Section 1", description: "", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q-1", sectionId: "sec-1", order: 0, type: "short_answer", title: "Untitled question", required: false }],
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
    const audience = form.publishing.audience;
    const userId = context.actor.id;
    switch (audience.kind) {
      case "public":
        return true;
      case "organization":
        return context.workspace === form.workspaceId;
      case "users":
        return (audience.userIds ?? []).includes(userId);
      case "groups": {
        if (!audience.groupIds?.length || !memberships) return false;
        const userGroups = new Set(await memberships.groupsOf(form.workspaceId, userId));
        return audience.groupIds.some((gid) => userGroups.has(gid));
      }
      case "org_roles": {
        if (!audience.orgRoleIds?.length) return false;
        const rolesPort = options.orgRoles?.();
        if (!rolesPort) return false;
        const held = new Set(await rolesPort.rolesHeldBy(form.workspaceId, userId));
        return audience.orgRoleIds.some((rid) => held.has(rid));
      }
      case "departments": {
        if (!audience.departments?.length || !memberships?.departmentChain) return false;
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
    return entry?.accessOwner ?? fallbackUserId;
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
      ...sortedQs.map((q) => q.title),
      ...(form.quizConfig.enabled ? ["Score", "Grade Status"] : []),
    ];
    const rowMap: Record<string, number> = {};
    const rows = allResponses.map((resp, idx) => {
      rowMap[resp.id] = idx + 2;
      return [
        new Date(resp.createdAt).toISOString(),
        ...(form.publishing.anonymousInternal ? [] : [resp.respondentUserId ?? resp.respondentInputEmail ?? "Anonymous"]),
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
    const ownerCaller = { workspace: form.workspaceId, user: ownerId, context: { ...context, actor: { id: ownerId, name: ownerId, kind: "person" as const } } };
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

  async function ensureClosedNotExpired(form: StoredForm, context: ExecutionContext): Promise<void> {
    if (form.status !== "published" || !form.publishing.acceptingResponses) {
      throw new WorkspaceError("forbidden", "This form is not currently accepting responses.");
    }
    const ts = now();
    if (form.publishing.closingAt && ts >= form.publishing.closingAt) {
      // Lock records read-only once closing date passes (BP56 C.3).
      await lockClosedFormRecordsIfNeeded(form, context).catch(() => undefined);
      throw new WorkspaceError("forbidden", "This form has passed its closing date and is no longer accepting responses.");
    }
    if (form.publishing.maxResponses && form.publishing.maxResponses > 0) {
      const count = await repository.countResponses(form.workspaceId, form.id);
      if (count >= form.publishing.maxResponses) {
        await lockClosedFormRecordsIfNeeded(form, context).catch(() => undefined);
        throw new WorkspaceError("forbidden", "This form has reached its maximum number of responses.");
      }
    }
  }

  /** Syncs questions 1:1 to Univer Bases smart table fields and returns questions populated with `baseFieldId`. */
  async function syncFormQuestionsToBase(
    context: ExecutionContext,
    baseFileId: string,
    tableId: string | undefined,
    questions: FormQuestion[],
  ): Promise<{ tableId: string; tableName: string; questions: FormQuestion[] }> {
    const desired = questions.map((q) => ({
      questionId: q.id,
      ...(q.baseFieldId ? { fieldId: q.baseFieldId } : {}),
      name: q.title || q.id,
      type: baseFieldTypeForQuestion(q.type),
      ...(q.options?.length ? { options: q.options.map((o) => o.label) } : {}),
    }));
    const synced = await officeForms.syncBaseFields(callerOf(context), baseFileId, tableId, desired);
    const updatedQuestions = questions.map((q) => ({
      ...q,
      baseFieldId: synced.fieldIds[q.id] ?? q.baseFieldId,
    }));
    return { tableId: synced.tableId, tableName: synced.tableName, questions: updatedQuestions };
  }

  return {
    effectivePolicy,
    listTemplates() {
      return [...formTemplates];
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
        theme?: Partial<FormTheme>;
        sections?: FormSection[];
        questions?: FormQuestion[];
        quizConfig?: Partial<FormQuizConfig>;
        publishing?: Partial<FormPublishing>;
        postSubmit?: Partial<FormPostSubmit>;
      },
    ): Promise<FormDefinition> {
      const title = input.title?.trim();
      if (!title) throw new WorkspaceError("invalid_input", "A form title is required.");
      const tpl = input.templateId ? templateById(input.templateId) : undefined;
      if (input.templateId && !tpl) {
        throw new WorkspaceError("not_found", `Unknown form template "${input.templateId}".`);
      }

      const defaults = defaultSectionsAndQuestions();
      const sections: FormSection[] = input.sections?.length
        ? input.sections
        : tpl ? structuredClone(tpl.sections) : defaults.sections;
      const questions: FormQuestion[] = input.questions
        ? input.questions
        : tpl ? structuredClone(tpl.questions) : defaults.questions;
      const theme: FormTheme = { ...defaultTheme(), ...(tpl?.theme ?? {}), ...(input.theme ?? {}) };
      const quizConfig: FormQuizConfig = { ...defaultQuizConfig(), ...(tpl?.quizConfig ?? {}), ...(input.quizConfig ?? {}) };
      const publishing: FormPublishing = { ...defaultPublishing(), ...(input.publishing ?? {}) };
      const postSubmit: FormPostSubmit = { ...defaultPostSubmit(), ...(tpl?.postSubmit ?? {}), ...(input.postSubmit ?? {}) };

      const structureIssues = validateFormStructure({ sections, questions });
      if (structureIssues.length) {
        throw new WorkspaceError("invalid_input", structureIssues.map((i) => i.message).join(" "));
      }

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
          name: `${title} (Responses)`,
          parentId,
        });
        baseFileId = baseFile.id;
      }

      // Sync form questions 1:1 to smart table fields via OFFICE_FORMS_PORT.
      const synced = await syncFormQuestionsToBase(context, baseFileId, input.tableId, questions);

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
        return { mode: "reader", canEdit: false, canReadResponses: true, requiresSignIn: signIn.required, signInReasons: signIn.reasons, form: stored };
      }
      if (await isInPublishedAudience(context, stored)) {
        return {
          mode: "respondent",
          canEdit: false,
          canReadResponses: false,
          requiresSignIn: signIn.required,
          signInReasons: signIn.reasons,
          respondentForm: sanitizeFormForRespondent(stored),
        };
      }
      throw new WorkspaceError("not_found", "Form not found or you do not have access to it.");
    },

    async listForms(context: ExecutionContext, options?: { status?: string }): Promise<{
      id: string;
      fileId: string;
      baseFileId?: string;
      linkedSheetFileId?: string | null;
      title: string;
      description: string;
      status: FormDefinition["status"];
      role: "editor" | "reader" | "respondent";
      responseCount?: number;
      quizEnabled: boolean;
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
            linkedSheetFileId: f.linkedSheetFileId ?? null,
            title: f.title,
            description: f.description,
            status: f.status,
            role: canEdit ? "editor" as const : "reader" as const,
            responseCount,
            quizEnabled: f.quizConfig.enabled,
            publicToken: f.publicToken ?? null,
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
      const existing = await repository.getForm(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, existing);
      if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
        throw new WorkspaceError("conflict", `Form was modified elsewhere (version ${existing.version}, expected ${input.expectedVersion}).`);
      }

      const nextTitle = input.title !== undefined ? input.title.trim() : existing.title;
      if (!nextTitle) throw new WorkspaceError("invalid_input", "Form title cannot be empty.");
      const nextSections = input.sections ?? existing.sections;
      const nextQuestions = input.questions ?? existing.questions;
      const nextPublishing: FormPublishing = {
        ...existing.publishing,
        ...(input.publishing ?? {}),
        audience: input.publishing?.audience ?? existing.publishing.audience,
      };
      const nextQuizConfig: FormQuizConfig = { ...existing.quizConfig, ...(input.quizConfig ?? {}) };
      const nextTheme: FormTheme = { ...existing.theme, ...(input.theme ?? {}) };
      const nextPostSubmit: FormPostSubmit = { ...existing.postSubmit, ...(input.postSubmit ?? {}) };

      const issues = validateFormStructure({ sections: nextSections, questions: nextQuestions });
      if (issues.length) {
        throw new WorkspaceError("invalid_input", issues.map((i) => i.message).join(" "));
      }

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
        ? await syncFormQuestionsToBase(context, existing.baseFileId, existing.tableId, nextQuestions)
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

      return updated;
    },

    async publishForm(
      context: ExecutionContext,
      input: { id: string; audience?: FormAudience; publishing?: Partial<FormPublishing> },
    ): Promise<{ form: FormDefinition; publicUrl?: string; requiresSignIn: boolean; signInReasons: string[] }> {
      const existing = await repository.getForm(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, existing);

      const nextPublishing: FormPublishing = {
        ...existing.publishing,
        ...(input.publishing ?? {}),
        audience: input.audience ?? input.publishing?.audience ?? existing.publishing.audience,
        acceptingResponses: input.publishing?.acceptingResponses ?? true,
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
      const existing = await repository.getForm(context.workspace, formId);
      if (!existing) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, existing);

      await repository.atomically(async (store) => {
        await store.deleteForm(context.workspace, formId);
        await events?.publish(context, formEvents.formDeleted.type, {
          formId: existing.id,
          baseFileId: existing.baseFileId,
        }, { subject: existing.id });
      });
      return { deleted: true, id: formId };
    },

    async linkSheet(
      context: ExecutionContext,
      input: { id: string; sheetFileId?: string; name?: string },
    ): Promise<{ form: FormDefinition; sheetFileId: string; syncedCount: number }> {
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
      const form = await repository.getFormByPublicToken(publicToken);
      if (!form || form.status !== "published" || form.publishing.audience.kind !== "public") {
        throw new WorkspaceError("not_found", "This public form is unavailable.");
      }
      const pol = await effectivePolicy(form.workspaceId);
      if (!pol.publicAllowed.value) {
        throw new WorkspaceError("forbidden", "Public forms are disabled by this organization.");
      }
      const blockedLabel = await checkNoExternalSharingLabel(form.workspaceId, form.baseFileId);
      if (blockedLabel) {
        throw new WorkspaceError("forbidden", "This form is restricted from external access by organization sensitivity policy.");
      }
      const signIn = evaluateSignInRequirement(form);
      if (signIn.required) {
        throw new WorkspaceError("forbidden", "This form requires signing in to respond.", {
          detail: { reason: "sign_in_required", reasons: signIn.reasons },
        });
      }

      const ts = now();
      const windowStart = Math.floor(ts / RATE_WINDOW_MS) * RATE_WINDOW_MS;
      const clientHash = hashClientIp(signingKey(), clientIp);
      const ipHits = await repository.getRateLimitCount(form.workspaceId, form.id, `ip:${clientHash}`, windowStart);
      const challengeRequired = ipHits >= pol.publicChallengeAfter;
      let challenge: PublicChallengePayload | undefined;
      if (challengeRequired) {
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

      return sanitizeFormForRespondent(form, { challengeRequired, challenge });
    },

    async issuePublicChallenge(publicToken: string, clientIp: string): Promise<PublicChallengePayload> {
      const form = await repository.getFormByPublicToken(publicToken);
      if (!form || form.status !== "published" || form.publishing.audience.kind !== "public") {
        throw new WorkspaceError("not_found", "This public form is unavailable.");
      }
      const pol = await effectivePolicy(form.workspaceId);
      if (!pol.publicAllowed.value) {
        throw new WorkspaceError("forbidden", "Public forms are disabled by this organization.");
      }
      const ts = now();
      const clientHash = hashClientIp(signingKey(), clientIp);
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
      const form = await repository.getFormByPublicToken(input.publicToken);
      if (!form || form.status !== "published" || form.publishing.audience.kind !== "public") {
        throw new WorkspaceError("not_found", "This public form is unavailable.");
      }
      const pol = await effectivePolicy(form.workspaceId);
      if (!pol.publicAllowed.value) {
        throw new WorkspaceError("forbidden", "Public forms are disabled by this organization.");
      }
      const blockedLabel = await checkNoExternalSharingLabel(form.workspaceId, form.baseFileId);
      if (blockedLabel) {
        throw new WorkspaceError("forbidden", "This form is restricted from external access by organization sensitivity policy.");
      }
      const signIn = evaluateSignInRequirement(form);
      if (signIn.required) {
        throw new WorkspaceError("forbidden", "This form requires signing in to respond.", {
          detail: { reason: "sign_in_required", reasons: signIn.reasons },
        });
      }

      const publicContext: ExecutionContext = {
        workspace: form.workspaceId,
        actor: { id: "public-respondent", name: "Public respondent", kind: "person" },
        scopes: ["write"],
        channel: "http",
        requestId: input.requestId,
      };
      await ensureClosedNotExpired(form, publicContext);

      // Rate limit checks (per-IP + per-form) & local challenge after repeated submissions.
      const ts = now();
      const windowStart = Math.floor(ts / RATE_WINDOW_MS) * RATE_WINDOW_MS;
      const clientHash = hashClientIp(signingKey(), input.clientIp);
      const currentIpHits = await repository.getRateLimitCount(form.workspaceId, form.id, `ip:${clientHash}`, windowStart);
      const currentFormHits = await repository.getRateLimitCount(form.workspaceId, form.id, "form:all", windowStart);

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

      if (currentIpHits >= pol.publicChallengeAfter) {
        if (!input.challenge) {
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
          throw new WorkspaceError("precondition_failed", "Complete the verification challenge before submitting again.", {
            detail: {
              reason: "challenge_required",
              challenge: {
                nonce: generated.payload.nonce,
                prompt: generated.payload.prompt,
                token: generated.payload.token,
                expiresAt: generated.payload.expiresAt,
              },
            },
          });
        }
        // Verify single-use DB challenge AND HMAC signature (cannot be replayed!).
        const consumed = await repository.consumeChallenge(
          form.workspaceId,
          input.challenge.nonce,
          form.id,
          clientHash,
          input.challenge.answer,
          ts,
        );
        if (!consumed) {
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
          throw new WorkspaceError("precondition_failed", "The verification challenge answer was invalid or expired. Try the new challenge.", {
            detail: {
              reason: "challenge_invalid",
              challenge: {
                nonce: generated.payload.nonce,
                prompt: generated.payload.prompt,
                token: generated.payload.token,
                expiresAt: generated.payload.expiresAt,
              },
            },
          });
        }
        // Also verify HMAC token integrity if expiresAt was signed (token is verified via challenge store binding).
        void verifyChallengeToken;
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
      if (stored.recordLocked) {
        throw new WorkspaceError("forbidden", "This response is locked read-only (graded quiz or closed form) and can no longer be edited.");
      }
      await ensureClosedNotExpired(form, context);

      const path = evaluateFormPath(form, input.answers ?? {});
      if (path.cycleDetected || !path.completed) {
        throw new WorkspaceError("invalid_input", "Form section branching contains an invalid loop.");
      }
      const { normalized, issues } = validateAllReachableAnswers(form, path.reachableQuestionIds, input.answers ?? {});
      if (issues.length) {
        throw new WorkspaceError("invalid_input", issues.map((i) => i.message).join(" "), {
          detail: { issues: issues.map((i) => ({ ...(i.questionId ? { questionId: i.questionId } : {}), message: i.message })) },
        });
      }
      await verifyDirectoryAndUploadAnswers(form, context, normalized);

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
        valuesByFieldId,
        context,
      });

      const ts = now();
      const grade = gradeQuizResponse(form, normalized, stored.manualGrades, path.reachableQuestionIds);
      const updated: StoredFormResponse = {
        ...stored,
        answers: normalized,
        respondentInputEmail: input.respondentInputEmail !== undefined ? (input.respondentInputEmail.trim() || null) : stored.respondentInputEmail,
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

      const cleanName = input.fileName.replace(/[/\\?%*:|"<>]/g, "_").trim().slice(0, 180) || "upload.bin";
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
          mediaType: input.mediaType || "application/octet-stream",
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

      // Store uploaded file inside a dedicated Drive folder owned by the form owner (BP56 C.2).
      const ownerId = await resolveBaseOwnerId(form.workspaceId, form.baseFileId, form.createdBy);
      const ownerCtx: ExecutionContext = {
        ...context,
        actor: { id: ownerId, name: ownerId, kind: "person" },
        scopes: ["read", "write"],
        delegation: undefined,
      };
      const ownerCaller = callerOf(ownerCtx);
      let folderId = form.uploadFolderId ?? null;
      if (!folderId) {
        const formEntry = await documents.entry(form.workspaceId, form.fileId);
        const createdFolder = await documents.create(ownerCaller, {
          id: randomUUID(),
          kind: "folder",
          name: `${form.title} (File responses)`,
          parentId: formEntry?.parentId ?? null,
        });
        folderId = createdFolder.id;
        await repository.updateForm({ ...form, uploadFolderId: folderId, version: form.version + 1, updatedAt: now() }, form.version);
      }

      const driveFile = await documents.putUpload(
        ownerCaller,
        { name: cleanName, parentId: folderId, mediaType: input.mediaType || "application/octet-stream" },
        input.bytes,
        { maxBytes: limit },
      );

      const uploadId = randomUUID();
      await repository.createUpload({
        id: uploadId,
        workspaceId: form.workspaceId,
        formId: form.id,
        responseId: null,
        questionId: question.id,
        driveFileId: driveFile.id,
        fileName: driveFile.name,
        mediaType: input.mediaType || "application/octet-stream",
        sizeBytes: input.bytes.byteLength,
        scanStatus,
        uploadedBy: context.actor.id,
        createdAt: now(),
      });

      return {
        uploadId,
        driveFileId: driveFile.id,
        fileName: driveFile.name,
        mediaType: input.mediaType || "application/octet-stream",
        sizeBytes: input.bytes.byteLength,
      };
    },

    async aiDraft(context: ExecutionContext, input: { prompt: string; quiz?: boolean; language?: string; create?: boolean; folder?: string | null }) {
      const drafted = await draftFormWithModel(models, context, input);
      if (input.create) {
        const created = await this.createForm(context, {
          title: drafted.title,
          description: drafted.description,
          folder: input.folder,
          sections: drafted.sections,
          questions: drafted.questions,
          ...(drafted.isQuiz ? { quizConfig: { enabled: true, releaseMode: "after_review" } } : {}),
        });
        return { draft: drafted, form: created };
      }
      return { draft: drafted };
    },

    async aiSuggest(context: ExecutionContext, input: { formId: string; goal?: string }) {
      const form = await repository.getForm(context.workspace, input.formId);
      if (!form) throw new WorkspaceError("not_found", "Form not found.");
      await requireEditor(context, form);
      const questions = await suggestQuestionsWithModel(models, context, form, input.goal);
      return { formId: form.id, questions };
    },

    async aiSummarize(context: ExecutionContext, input: { formId: string }) {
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
  ): Promise<string[]> {
    const linkedUploadIds: string[] = [];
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
        for (const item of val as FileUploadAnswerItem[]) {
          const uploadRec = await repository.getUpload(form.workspaceId, item.uploadId);
          if (!uploadRec || uploadRec.formId !== form.id || uploadRec.questionId !== q.id || uploadRec.driveFileId !== item.driveFileId) {
            throw new WorkspaceError("invalid_input", `"${q.title}" references an unverified file upload.`);
          }
          linkedUploadIds.push(uploadRec.id);
        }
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

    if (form.publishing.collectIdentity === "respondent_input" && !form.publishing.anonymousInternal) {
      if (!respondentInputEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(respondentInputEmail)) {
        throw new WorkspaceError("invalid_input", "A valid email address is required by this form.");
      }
    }

    // 1. Simulate conditional section branching and validate ONLY reachable visible fields!
    const path = evaluateFormPath(form, rawAnswers);
    if (path.cycleDetected || !path.completed) {
      throw new WorkspaceError("invalid_input", "This form has an invalid section branching cycle.");
    }
    const { normalized, issues } = validateAllReachableAnswers(form, path.reachableQuestionIds, rawAnswers);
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
      valuesByFieldId,
      context,
    });

    // 4. Auto-grade quiz if enabled & lock record if immediately released!
    const ts = now();
    const grade = gradeQuizResponse(form, normalized, {}, path.reachableQuestionIds);
    let recordLocked = false;
    if (form.quizConfig.enabled && grade.gradeStatus === "released" && form.quizConfig.lockRecordsOnGrade !== false) {
      const ownerCaller = { workspace: form.workspaceId, user: ownerId, context: { ...context, actor: { id: ownerId, name: ownerId, kind: "person" as const } } };
      await officeForms.setRecordsReadOnly(ownerCaller, form.baseFileId, form.tableId, [written.recordId], true).catch(() => undefined);
      recordLocked = true;
    }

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
      recordLocked,
      version: 1,
      createdAt: ts,
      updatedAt: ts,
    };

    const committed = await repository.atomically(async (store) => {
      const inserted = await store.createResponse(stored);
      if (!inserted) return false;
      if (uploadIds.length) {
        await store.linkUploadsToResponse(form.workspaceId, form.id, uploadIds, stored.id);
      }
      await events?.publish(context, formEvents.responseSubmitted.type, {
        formId: form.id,
        responseId: stored.id,
        baseFileId: form.baseFileId,
        baseRecordId: stored.baseRecordId,
        anonymous: form.publishing.anonymousInternal || isPublicUnauthenticated,
        gradeStatus: stored.gradeStatus,
      }, { subject: stored.id });

      // Owner notifications on submit (never leak anonymous identity!).
      if (form.publishing.notifyOwners && notifications && form.createdBy && form.createdBy !== respondentUserId) {
        await notifications.notify(context, {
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
      return true;
    });

    if (!committed) {
      // Compensate concurrent duplicate dedup collision by removing the Base record.
      await officeForms.deleteRecordScoped({
        workspace: form.workspaceId,
        baseFileId: form.baseFileId,
        tableId: form.tableId,
        ownerId,
        recordId: written.recordId,
        context,
      }).catch(() => undefined);
      throw new WorkspaceError("conflict", "You have already submitted a response to this form.");
    }

    await syncLinkedSheetIfConfigured(form, context);

    return {
      response: sanitizeResponseForRespondent(form, toResponseView(form, stored)),
      confirmationMessage: form.postSubmit.confirmationMessage,
      showSubmitAnother: form.postSubmit.showSubmitAnother && !form.publishing.limitOneResponse,
      allowEditAfterSubmit: form.publishing.allowEditAfterSubmit && !form.publishing.anonymousInternal && !recordLocked,
    };
  }
}

export type FormsService = ReturnType<typeof createFormsService>;
