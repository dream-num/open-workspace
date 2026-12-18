import { API } from "@open-workspace/core/api";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { translate } from "@open-workspace/client-core/i18n";
import type {
  EffectiveFormsPolicy,
  FileUploadAnswerItem,
  FormAnswers,
  FormAudience,
  FormDefinition,
  FormPostSubmit,
  FormPublishing,
  FormQuestion,
  FormQuizConfig,
  FormResponseSummary,
  FormResponseView,
  FormSection,
  FormTableSchema,
  FormTemplateDefinition,
  FormTheme,
  PublicChallengePayload,
  PublicChallengeSubmission,
  RespondentFormView,
} from "@open-workspace/forms-contracts";

export interface FormDraft {
  title: string;
  description: string;
  sections: FormSection[];
  questions: FormQuestion[];
  isQuiz?: boolean;
}

export interface FormListItem {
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
}

export interface FormGetResult {
  mode: "editor" | "reader" | "respondent";
  canEdit: boolean;
  canReadResponses: boolean;
  requiresSignIn: boolean;
  signInReasons: string[];
  form?: FormDefinition;
  respondentForm?: RespondentFormView;
}

export interface SubmitResult {
  response: FormResponseView;
  confirmationMessage: string;
  showSubmitAnother: boolean;
  allowEditAfterSubmit: boolean;
}

export interface PublicApiError {
  code: string;
  message: string;
  detail?: { reason?: string; reasons?: string[]; challenge?: PublicChallengePayload; issues?: { questionId?: string; message: string }[] };
}

export interface FormDepartmentOption {
  id: string;
  name: string;
}

export const formsApi = {
  listDepartments: async (): Promise<FormDepartmentOption[]> => {
    try {
      const res = await callCapability<{ departments?: FormDepartmentOption[] } | FormDepartmentOption[]>("organization.department.list", {});
      return Array.isArray(res) ? res : (res.departments ?? []);
    } catch {
      return [];
    }
  },
  list: (status?: string) => callCapability<{ forms: FormListItem[] }>("forms.form.list", status ? { status } : {}),
  get: (id: string) => callCapability<FormGetResult>("forms.form.get", { id }),
  fields: (baseFileId: string, tableId?: string) =>
    callCapability<FormTableSchema>("forms.form.fields", { baseFileId, tableId }),
  create: (input: {
    title: string;
    description?: string;
    folder?: string | null;
    baseFileId?: string;
    tableId?: string;
    templateId?: string;
    fromAiDraft?: boolean;
    sections?: FormSection[];
    questions?: FormQuestion[];
    quizConfig?: Partial<FormQuizConfig>;
    publishing?: Partial<FormPublishing>;
    postSubmit?: Partial<FormPostSubmit>;
    theme?: Partial<FormTheme>;
  }) => callCapability<FormDefinition>("forms.form.create", input),
  update: (input: {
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
  }) => callCapability<FormDefinition>("forms.form.update", input),
  remove: (id: string) => callCapability<{ deleted: boolean; id: string }>("forms.form.delete", { id }),
  publish: (input: { id: string; audience?: FormAudience; publishing?: Partial<FormPublishing> }) =>
    callCapability<{ form: FormDefinition; publicUrl?: string; requiresSignIn: boolean; signInReasons: string[] }>("forms.form.publish", input),
  unpublish: (input: { id: string; status?: "closed" | "draft"; lockRecords?: boolean }) =>
    callCapability<{ form: FormDefinition; lockedRecords: number }>("forms.form.unpublish", input),
  linkSheet: (input: { id: string; sheetFileId?: string; name?: string }) =>
    callCapability<{ form: FormDefinition; sheetFileId: string; syncedCount: number }>("forms.sheet.link", input),
  templates: () => callCapability<{ templates: FormTemplateDefinition[] }>("forms.templates.list", {}),
  policy: () => callCapability<EffectiveFormsPolicy>("forms.policy.get", {}),

  submitResponse: (input: { formId: string; answers: FormAnswers; respondentInputEmail?: string }) =>
    callCapability<SubmitResult>("forms.response.submit", input),
  listResponses: (formId: string) =>
    callCapability<{ responses: FormResponseView[]; total: number }>("forms.response.list", { formId }),
  myResponses: (formId: string) =>
    callCapability<{ responses: FormResponseView[] }>("forms.response.mine", { formId }),
  updateResponse: (input: { id: string; answers: FormAnswers; respondentInputEmail?: string }) =>
    callCapability<FormResponseView>("forms.response.update", input),
  deleteResponse: (id: string) =>
    callCapability<{ deleted: boolean; id: string }>("forms.response.delete", { id }),
  summary: (formId: string) =>
    callCapability<FormResponseSummary>("forms.response.summary", { formId }),

  gradeQuiz: (input: { responseId: string; grades: Record<string, { points: number; feedback?: string }>; releaseNow?: boolean }) =>
    callCapability<FormResponseView>("forms.quiz.grade", input),
  releaseQuiz: (input: { formId: string; responseIds?: string[] }) =>
    callCapability<{ releasedCount: number; responseIds: string[] }>("forms.quiz.release", input),

  aiDraft: (input: { prompt: string; quiz?: boolean }) =>
    callCapability<{ draft: FormDraft }>("forms.ai.draft", { ...input, create: false }),
  aiSuggest: (input: { formId: string; questionId?: string; goal?: string }) =>
    callCapability<{ formId: string; questions: FormQuestion[]; options?: string[] }>("forms.ai.suggest", input),
  aiSummarize: (formId: string) =>
    callCapability<{ formId: string; totalResponses: number; overview: string; themes: { theme: string; count: number; examples: string[] }[]; openQuestionsAnalyzed: number }>("forms.ai.summarize", { formId }),

  async uploadFile(formId: string, questionId: string, file: File): Promise<FileUploadAnswerItem> {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    const contentBase64 = btoa(binary);
    const res = await fetch(`${API}/forms/${encodeURIComponent(formId)}/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ questionId, fileName: file.name, mediaType: file.type || "application/octet-stream", contentBase64 }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body?.message || translate("forms.runner.uploadFailed"));
    return body as FileUploadAnswerItem;
  },

  async buildPrefill(formId: string, values: Record<string, string | number | string[]>): Promise<{ query: string; url: string }> {
    const res = await fetch(`${API}/forms/${encodeURIComponent(formId)}/prefill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ values }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body?.message || translate("forms.publish.prefillFailed"));
    return body as { query: string; url: string };
  },

  async getPublicForm(token: string): Promise<{ ok: true; data: RespondentFormView } | { ok: false; error: PublicApiError }> {
    const res = await fetch(`${API}/forms/public/${encodeURIComponent(token)}`);
    const body = await res.json();
    if (!res.ok) return { ok: false, error: body as PublicApiError };
    return { ok: true, data: body as RespondentFormView };
  },

  async issuePublicChallenge(token: string): Promise<PublicChallengePayload> {
    const res = await fetch(`${API}/forms/public/${encodeURIComponent(token)}/challenge`, { method: "POST" });
    const body = await res.json();
    if (!res.ok) throw new Error(body?.message || translate("forms.runner.challengeFailed"));
    return body as PublicChallengePayload;
  },

  async submitPublicResponse(
    token: string,
    payload: { answers: FormAnswers; respondentInputEmail?: string; challenge?: PublicChallengeSubmission },
  ): Promise<{ ok: true; data: SubmitResult } | { ok: false; error: PublicApiError }> {
    const res = await fetch(`${API}/forms/public/${encodeURIComponent(token)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json();
    if (!res.ok) return { ok: false, error: body as PublicApiError };
    return { ok: true, data: body as SubmitResult };
  },
};
