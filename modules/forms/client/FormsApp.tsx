import { useEffect, useState, type CSSProperties } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { translateText, useT } from "@open-workspace/client-core/i18n";
import {
  Check,
  ChevronLeft,
  ClipboardList,
  Eye,
  Plus,
  Send,
  Sparkles,
  Table,
  Trash2,
} from "@open-workspace/client-core/ui/icons";
import {
  formTemplates,
  type FormDefinition,
  type FormPostSubmit,
  type FormPublishing,
  type FormQuizConfig,
  type FormResponseView,
  type IdentityCollectionMode,
  type RespondentFormView,
} from "@open-workspace/forms-contracts";
import { formsApi, type FormGetResult, type FormListItem } from "./api";
import { FormBuilder } from "./FormBuilder";
import { FormRunner } from "./FormRunner";
import { PublishDialog } from "./PublishDialog";
import { ResponsesTab } from "./ResponsesTab";
import "./forms.css";

function parseFormsRoute(route: string): {
  view: "home" | "editor" | "respond";
  formId?: string;
  tab: "questions" | "responses" | "settings";
  query: string;
} {
  const [pathPart, query = ""] = route.split("?");
  const segments = pathPart.replace(/^\/+/, "").split("/").filter(Boolean);
  if (segments.length <= 1) return { view: "home", tab: "questions", query };
  const formId = decodeURIComponent(segments[1]);
  const sub = segments[2];
  if (sub === "respond") return { view: "respond", formId, tab: "questions", query };
  if (sub === "responses") return { view: "editor", formId, tab: "responses", query };
  if (sub === "settings") return { view: "editor", formId, tab: "settings", query };
  return { view: "editor", formId, tab: "questions", query };
}

export default function FormsApp({ app, route }: AppPageProps) {
  const parsed = parseFormsRoute(route);
  if (parsed.view === "respond" && parsed.formId) {
    return <RespondPage formId={parsed.formId} query={parsed.query} />;
  }
  if (parsed.view === "editor" && parsed.formId) {
    return <FormWorkspace formId={parsed.formId} initialTab={parsed.tab} backHref="#/forms" />;
  }
  return <FormsHome app={app} />;
}

function FormsHome({ app }: { app: AppPageProps["app"] }) {
  const t = useT();
  const [forms, setForms] = useState<FormListItem[]>([]);
  const [search, setSearch] = useState("");
  const [aiPrompt, setAiPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadForms = async () => {
    try {
      const res = await formsApi.list();
      setForms(res.forms);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadForms();
  }, []);

  const handleCreateBlank = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await formsApi.create({ title: t("forms.home.untitledTitle") });
      window.location.hash = `#/forms/${encodeURIComponent(created.id)}`;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateFromTemplate = async (templateId: string, name: string) => {
    setBusy(true);
    setError(null);
    try {
      const created = await formsApi.create({ title: name, templateId });
      window.location.hash = `#/forms/${encodeURIComponent(created.id)}`;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAiDraft = async () => {
    if (!aiPrompt.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await formsApi.aiDraft({ prompt: aiPrompt.trim(), create: true });
      if (res.form) {
        window.location.hash = `#/forms/${encodeURIComponent(res.form.id)}`;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await formsApi.remove(id);
      await loadForms();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const filtered = forms.filter((f) => {
    if (!search.trim()) return true;
    const needle = search.trim().toLowerCase();
    return f.title.toLowerCase().includes(needle) || f.description.toLowerCase().includes(needle);
  });

  const statusLabel = (status: FormDefinition["status"]) =>
    status === "published"
      ? t("forms.status.published")
      : status === "closed"
        ? t("forms.status.closed")
        : t("forms.status.draft");

  return (
    <div className="fm-home">
      <ProductBar
        app={app}
        search={{ label: t("forms.home.searchPlaceholder"), value: search, onChange: setSearch }}
      />

      <section className="fm-gallery-band">
        <div className="fm-gallery-inner">
          <div className="fm-gallery-head">
            <h2>{t("forms.home.startNew")}</h2>
            <form
              className="fm-ai-bar"
              onSubmit={(e) => {
                e.preventDefault();
                void handleAiDraft();
              }}
            >
              <input
                type="text"
                aria-label={t("forms.home.aiPromptPlaceholder")}
                placeholder={t("forms.home.aiPromptPlaceholder")}
                value={aiPrompt}
                onChange={(e) => setAiPrompt(e.target.value)}
              />
              <button type="submit" className="fm-btn fm-btn-primary" disabled={busy || !aiPrompt.trim()}>
                <Sparkles size={14} /> {t("forms.home.aiDraftButton")}
              </button>
            </form>
          </div>

          {error && <div className="fm-banner fm-banner-error" role="alert" style={{ marginBottom: 14 }}>{error}</div>}

          <div className="fm-templates">
            <button type="button" className="fm-template-card" disabled={busy} onClick={() => void handleCreateBlank()}>
              <div className="fm-template-preview">
                <Plus size={36} color="currentColor" />
              </div>
              <span className="fm-template-title">{t("forms.home.blankForm")}</span>
              <span className="fm-template-sub">{t("forms.home.blankSubtitle")}</span>
            </button>

            {formTemplates.map((tpl) => {
              const tplName = translateText(`forms.template.form.${tpl.id}.name`, tpl.name);
              const tplSub = translateText(`forms.template.form.${tpl.id}.subtitle`, tpl.category);
              return (
                <button
                  key={tpl.id}
                  type="button"
                  className="fm-template-card"
                  disabled={busy}
                  onClick={() => void handleCreateFromTemplate(tpl.id, tplName)}
                >
                  <div
                    className="fm-template-preview"
                    style={{ "--fm-tpl-bg": tpl.theme.backgroundColor, "--fm-tpl-accent": tpl.theme.accentColor } as CSSProperties}
                  >
                    <ClipboardList size={32} color="currentColor" />
                  </div>
                  <span className="fm-template-title">{tplName}</span>
                  <span className="fm-template-sub">{tplSub}</span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <section className="fm-list-band">
        <div className="fm-list-inner">
          <div className="fm-list-head">
            <h2>{t("forms.home.recentForms")}</h2>
          </div>
          {filtered.length === 0 ? (
            <p className="fm-q-desc">{t("forms.home.emptyList")}</p>
          ) : (
            <div className="fm-grid">
              {filtered.map((item) => {
                const href = item.role === "respondent"
                  ? `#/forms/${encodeURIComponent(item.id)}/respond`
                  : `#/forms/${encodeURIComponent(item.id)}`;
                return (
                  <div key={item.id} className="fm-form-card">
                    <div className="fm-form-card-top" />
                    <div className="fm-form-card-body">
                      <a className="fm-form-card-title" href={href}>{item.title}</a>
                      <div className="fm-form-card-meta">
                        <span className={`fm-badge fm-badge-${item.status}`}>{statusLabel(item.status)}</span>
                        {item.quizEnabled && <span className="fm-badge">{t("forms.badge.quiz")}</span>}
                        {typeof item.responseCount === "number" && (
                          <span>{t("forms.home.responseCount", { count: String(item.responseCount) })}</span>
                        )}
                      </div>
                    </div>
                    <div className="fm-form-card-actions">
                      <a className="fm-btn fm-btn-sm" href={href}>
                        {item.role === "respondent" ? t("forms.action.fillForm") : t("forms.action.open")}
                      </a>
                      {item.baseFileId && (
                        <a className="fm-btn fm-btn-sm" href={`#/file/${encodeURIComponent(item.baseFileId)}`}>
                          <Table size={12} /> {t("forms.action.smartTable")}
                        </a>
                      )}
                      {item.role === "editor" && (
                        <button
                          type="button"
                          className="fm-btn fm-btn-sm fm-btn-danger"
                          aria-label={t("forms.action.delete")}
                          onClick={() => void handleDelete(item.id)}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export function FormWorkspace({
  formId,
  initialTab = "questions",
  backHref = "#/forms",
}: {
  formId: string;
  initialTab?: "questions" | "responses" | "settings";
  backHref?: string;
}) {
  const t = useT();
  const [result, setResult] = useState<FormGetResult | null>(null);
  const [tab, setTab] = useState<"questions" | "responses" | "settings">(initialTab);
  const [showPublish, setShowPublish] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    let alive = true;
    setError(null);
    void formsApi.get(formId).then(
      (res) => { if (alive) setResult(res); },
      (err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { alive = false; };
  }, [formId]);

  if (error) {
    return (
      <div className="fm-shell">
        <div className="fm-canvas">
          <div className="fm-card fm-col">
            <div className="fm-banner fm-banner-error" role="alert">{error}</div>
            <a className="fm-btn" href={backHref} style={{ width: "fit-content" }}>
              <ChevronLeft size={14} /> {t("forms.action.back")}
            </a>
          </div>
        </div>
      </div>
    );
  }

  if (!result) {
    return (
      <div className="fm-shell">
        <div className="fm-canvas">
          <div className="fm-card" role="status">{t("forms.loading")}</div>
        </div>
      </div>
    );
  }

  if (result.mode === "respondent" && result.respondentForm) {
    return (
      <FormRunner
        form={result.respondentForm}
        onBack={() => { window.location.hash = backHref; }}
      />
    );
  }

  const form = result.form!;
  const style = {
    "--fm-accent": form.theme.accentColor || "#673ab7",
    "--fm-bg": form.theme.backgroundColor || "#f0ebf8",
  } as CSSProperties;

  const updateFormState = (updated: FormDefinition) => {
    setResult((prev) => (prev ? { ...prev, form: updated } : prev));
  };

  const statusText = form.status === "published"
    ? t("forms.status.published")
    : form.status === "closed"
      ? t("forms.status.closed")
      : t("forms.status.draft");

  return (
    <div className="fm-shell" style={style}>
      <header className="fm-topbar">
        <div className="fm-topbar-row">
          <div className="fm-topbar-left">
            <a className="fm-btn fm-btn-sm" href={backHref}>
              <ChevronLeft size={14} /> {t("forms.action.allForms")}
            </a>
            <ClipboardList size={22} color={form.theme.accentColor || "#673ab7"} />
            <strong style={{ fontSize: 16 }}>{form.title}</strong>
            <span className={`fm-badge fm-badge-${form.status}`}>{statusText}</span>
          </div>
          <div className="fm-topbar-actions">
            <a className="fm-btn fm-btn-sm" href={`#/file/${encodeURIComponent(form.baseFileId)}`}>
              <Table size={14} /> {t("forms.action.smartTable")}
            </a>
            <a className="fm-btn fm-btn-sm" href={`#/forms/${encodeURIComponent(form.id)}/respond`}>
              <Eye size={14} /> {t("forms.action.preview")}
            </a>
            {result.canEdit && (
              <button type="button" className="fm-btn fm-btn-primary" onClick={() => setShowPublish(true)}>
                <Send size={14} /> {t("forms.action.publish")}
              </button>
            )}
          </div>
        </div>
        <div className="fm-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "questions"}
            className={`fm-tab${tab === "questions" ? " active" : ""}`}
            onClick={() => setTab("questions")}
          >
            {t("forms.tabs.questions")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "responses"}
            className={`fm-tab${tab === "responses" ? " active" : ""}`}
            onClick={() => setTab("responses")}
          >
            {t("forms.tabs.responses")}
          </button>
          {result.canEdit && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === "settings"}
              className={`fm-tab${tab === "settings" ? " active" : ""}`}
              onClick={() => setTab("settings")}
            >
              {t("forms.tabs.settings")}
            </button>
          )}
        </div>
      </header>

      {tab === "questions" && (
        <FormBuilder form={form} canEdit={result.canEdit} onSaved={updateFormState} />
      )}
      {tab === "responses" && (
        <ResponsesTab form={form} canEdit={result.canEdit} onFormUpdated={updateFormState} />
      )}
      {tab === "settings" && result.canEdit && (
        <FormSettingsTab form={form} onSaved={updateFormState} />
      )}

      {showPublish && (
        <PublishDialog
          form={form}
          onUpdated={updateFormState}
          onClose={() => setShowPublish(false)}
        />
      )}
    </div>
  );
}

function FormSettingsTab({ form, onSaved }: { form: FormDefinition; onSaved: (form: FormDefinition) => void }) {
  const t = useT();
  const [quiz, setQuiz] = useState<FormQuizConfig>(form.quizConfig);
  const [pub, setPub] = useState<FormPublishing>(form.publishing);
  const [post, setPost] = useState<FormPostSubmit>(form.postSubmit);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await formsApi.update({
        id: form.id,
        expectedVersion: form.version,
        quizConfig: quiz,
        publishing: pub,
        postSubmit: post,
      });
      onSaved(updated);
      setNotice(t("forms.settings.savedNotice"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fm-canvas">
      <div className="fm-card fm-col">
        <h2 style={{ margin: 0, fontSize: 18 }}>{t("forms.settings.quizHeading")}</h2>
        <label className="fm-toggle">
          <input
            type="checkbox"
            checked={quiz.enabled}
            onChange={(e) => setQuiz((prev) => ({ ...prev, enabled: e.target.checked }))}
          />
          <span>{t("forms.settings.makeQuiz")}</span>
        </label>
        {quiz.enabled && (
          <div className="fm-col">
            <div className="fm-field" style={{ maxWidth: 280 }}>
              <label htmlFor="fm-release-mode">{t("forms.settings.releaseMode")}</label>
              <select
                id="fm-release-mode"
                className="fm-select"
                value={quiz.releaseMode}
                onChange={(e) => setQuiz((prev) => ({ ...prev, releaseMode: e.target.value as "immediately" | "after_review" }))}
              >
                <option value="immediately">{t("forms.settings.releaseImmediately")}</option>
                <option value="after_review">{t("forms.settings.releaseAfterReview")}</option>
              </select>
            </div>
            <label className="fm-toggle">
              <input
                type="checkbox"
                checked={quiz.showPointValues}
                onChange={(e) => setQuiz((prev) => ({ ...prev, showPointValues: e.target.checked }))}
              />
              <span>{t("forms.settings.showPointValues")}</span>
            </label>
            <label className="fm-toggle">
              <input
                type="checkbox"
                checked={quiz.showCorrectAnswers}
                onChange={(e) => setQuiz((prev) => ({ ...prev, showCorrectAnswers: e.target.checked }))}
              />
              <span>{t("forms.settings.showCorrectAnswers")}</span>
            </label>
          </div>
        )}
      </div>

      <div className="fm-card fm-col">
        <h2 style={{ margin: 0, fontSize: 18 }}>{t("forms.settings.responsesHeading")}</h2>
        <div className="fm-field" style={{ maxWidth: 300 }}>
          <label htmlFor="fm-identity-mode">{t("forms.settings.collectIdentity")}</label>
          <select
            id="fm-identity-mode"
            className="fm-select"
            value={pub.collectIdentity}
            onChange={(e) => setPub((prev) => ({ ...prev, collectIdentity: e.target.value as IdentityCollectionMode }))}
          >
            <option value="verified">{t("forms.settings.identityVerified")}</option>
            <option value="respondent_input">{t("forms.settings.identityInput")}</option>
            <option value="do_not_collect">{t("forms.settings.identityNone")}</option>
          </select>
        </div>

        <label className="fm-toggle">
          <input
            type="checkbox"
            checked={pub.anonymousInternal}
            onChange={(e) => setPub((prev) => ({ ...prev, anonymousInternal: e.target.checked }))}
          />
          <span>{t("forms.settings.anonymousInternal")}</span>
        </label>
        <label className="fm-toggle">
          <input
            type="checkbox"
            checked={pub.limitOneResponse}
            onChange={(e) => setPub((prev) => ({ ...prev, limitOneResponse: e.target.checked }))}
          />
          <span>{t("forms.settings.limitOneResponse")}</span>
        </label>
        <label className="fm-toggle">
          <input
            type="checkbox"
            checked={pub.allowEditAfterSubmit}
            onChange={(e) => setPub((prev) => ({ ...prev, allowEditAfterSubmit: e.target.checked }))}
          />
          <span>{t("forms.settings.allowEditAfterSubmit")}</span>
        </label>
        <label className="fm-toggle">
          <input
            type="checkbox"
            checked={Boolean(pub.shuffleQuestions)}
            onChange={(e) => setPub((prev) => ({ ...prev, shuffleQuestions: e.target.checked }))}
          />
          <span>{t("forms.settings.shuffleQuestions")}</span>
        </label>
        <label className="fm-toggle">
          <input
            type="checkbox"
            checked={pub.notifyOwners}
            onChange={(e) => setPub((prev) => ({ ...prev, notifyOwners: e.target.checked }))}
          />
          <span>{t("forms.settings.notifyOwners")}</span>
        </label>

        <div className="fm-row" style={{ flexWrap: "wrap", gap: 16 }}>
          <div className="fm-field" style={{ maxWidth: 200 }}>
            <label htmlFor="fm-max-responses">{t("forms.settings.maxResponses")}</label>
            <input
              id="fm-max-responses"
              type="number"
              min={1}
              className="fm-input"
              value={pub.maxResponses ?? ""}
              onChange={(e) => setPub((prev) => ({ ...prev, maxResponses: e.target.value ? Number(e.target.value) : null }))}
            />
          </div>
          <div className="fm-field" style={{ maxWidth: 260 }}>
            <label htmlFor="fm-closing-at">{t("forms.settings.closingAt")}</label>
            <input
              id="fm-closing-at"
              type="datetime-local"
              className="fm-input"
              value={
                typeof pub.closingAt === "number" && Number.isFinite(pub.closingAt)
                  ? new Date(pub.closingAt - new Date(pub.closingAt).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
                  : ""
              }
              onChange={(e) => {
                const raw = e.target.value;
                const parsed = raw ? Date.parse(raw) : Number.NaN;
                setPub((prev) => ({ ...prev, closingAt: Number.isFinite(parsed) ? parsed : null }));
              }}
            />
          </div>
        </div>
      </div>

      <div className="fm-card fm-col">
        <h2 style={{ margin: 0, fontSize: 18 }}>{t("forms.settings.postSubmitHeading")}</h2>
        <div className="fm-field">
          <label htmlFor="fm-confirm-msg">{t("forms.settings.confirmationMessage")}</label>
          <textarea
            id="fm-confirm-msg"
            rows={2}
            className="fm-textarea"
            value={post.confirmationMessage}
            onChange={(e) => setPost((prev) => ({ ...prev, confirmationMessage: e.target.value }))}
          />
        </div>
        <label className="fm-toggle">
          <input
            type="checkbox"
            checked={post.sendCopyToRespondent}
            onChange={(e) => setPost((prev) => ({ ...prev, sendCopyToRespondent: e.target.checked }))}
          />
          <span>{t("forms.settings.sendResponseCopy")}</span>
        </label>
        <label className="fm-toggle">
          <input
            type="checkbox"
            checked={post.showSubmitAnother}
            onChange={(e) => setPost((prev) => ({ ...prev, showSubmitAnother: e.target.checked }))}
          />
          <span>{t("forms.settings.showSubmitAnother")}</span>
        </label>
      </div>

      {notice && <div className="fm-banner fm-banner-success" role="status">{notice}</div>}
      {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}

      <div className="fm-row" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="fm-btn fm-btn-primary" disabled={busy} onClick={() => void handleSave()}>
          <Check size={14} /> {t("forms.action.save")}
        </button>
      </div>
    </div>
  );
}

function RespondPage({ formId, query }: { formId: string; query: string }) {
  const t = useT();
  const [formView, setFormView] = useState<RespondentFormView | null>(null);
  const [myResp, setMyResp] = useState<FormResponseView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setError(null);
    void Promise.all([
      formsApi.get(formId),
      formsApi.myResponses(formId).catch(() => ({ responses: [] })),
    ]).then(
      ([res, mine]) => {
        if (!alive) return;
        if (res.respondentForm) {
          setFormView(res.respondentForm);
        } else if (res.form) {
          const f = res.form;
          setFormView({
            id: f.id,
            title: f.title,
            description: f.description,
            status: f.status,
            acceptingResponses: f.publishing.acceptingResponses,
            requiresSignIn: res.requiresSignIn,
            signInReasons: res.signInReasons,
            theme: f.theme,
            sections: f.sections,
            questions: f.questions.map((q) => ({
              ...q,
              quiz: f.quizConfig.enabled && q.quiz && f.quizConfig.showPointValues
                ? { points: q.quiz.points, showPointValues: true }
                : undefined,
            })),
            quizEnabled: f.quizConfig.enabled,
            showPointValues: f.quizConfig.enabled && f.quizConfig.showPointValues,
            collectIdentity: f.publishing.collectIdentity,
            anonymousInternal: f.publishing.anonymousInternal,
            limitOneResponse: f.publishing.limitOneResponse,
            allowEditAfterSubmit: f.publishing.allowEditAfterSubmit,
            shuffleQuestions: Boolean(f.publishing.shuffleQuestions),
            closingAt: f.publishing.closingAt ?? null,
            maxResponses: f.publishing.maxResponses ?? null,
            ...(f.publishing.prefillableQuestionIds !== undefined
              ? { prefillableQuestionIds: f.publishing.prefillableQuestionIds }
              : {}),
            postSubmit: f.postSubmit,
          });
        }
        if (mine.responses.length > 0 && res.form?.publishing.allowEditAfterSubmit && !mine.responses[0].recordLocked) {
          setMyResp(mine.responses[0]);
        } else if (mine.responses.length > 0 && res.respondentForm?.allowEditAfterSubmit && !mine.responses[0].recordLocked) {
          setMyResp(mine.responses[0]);
        }
      },
      (err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { alive = false; };
  }, [formId]);

  if (error) {
    return (
      <div className="fm-shell">
        <div className="fm-canvas">
          <div className="fm-card fm-col">
            <div className="fm-banner fm-banner-error" role="alert">{error}</div>
            <a className="fm-btn" href="#/forms" style={{ width: "fit-content" }}>
              <ChevronLeft size={14} /> {t("forms.action.back")}
            </a>
          </div>
        </div>
      </div>
    );
  }

  if (!formView) {
    return (
      <div className="fm-shell">
        <div className="fm-canvas">
          <div className="fm-card" role="status">{t("forms.loading")}</div>
        </div>
      </div>
    );
  }

  return (
    <FormRunner
      form={formView}
      initialQuery={query}
      existingResponseId={myResp?.id}
      initialAnswers={myResp?.answers}
      onBack={() => { window.location.hash = "#/forms"; }}
    />
  );
}
