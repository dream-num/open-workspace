import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { appById, type AppPageProps } from "@open-workspace/client-core/apps";
import { PageSurface, SurfaceSearchBox } from "@open-workspace/client-core/frames/PageSurface";
import { NewMark, ProductIcon } from "@open-workspace/client-core/shell";
import { translateText, useT } from "@open-workspace/client-core/i18n";
import { formDelivery } from "./delivery";
import {
  Check,
  ChevronLeft,
  CloudCheck,
  Eye,
  Palette,
  Trash2,
  X,
} from "@open-workspace/client-core/ui/icons";
import { ShareButton, useSharing } from "@open-workspace/client-core/sharing";
import {
  formTemplates,
  type FormDefinition,
  type FormPostSubmit,
  type FormPublishing,
  type FormQuizConfig,
  type FormResponseView,
  type FormTheme,
  type IdentityCollectionMode,
  type RespondentFormView,
} from "@open-workspace/forms-contracts";
import { formsApi, type FormGetResult } from "./api";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { FormThumbnail } from "./FormCover";
import { useFormList } from "./use-form-list";
import { ACCENT_SWATCHES, blankQuestion, FormBuilder, type FormBuilderHandle } from "./FormBuilder";
import { FormPicture } from "./FormPicture";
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

function TemplateMiniature({ accent, bg, variant }: { accent: string; bg: string; variant: string }) {
  return (
    <svg viewBox="0 0 180 120" width="100%" height="100%" aria-hidden preserveAspectRatio="xMidYMid slice">
      <rect width="180" height="120" fill={bg} />
      <rect x="22" y="12" width="136" height="30" rx="6" fill="#ffffff" />
      <rect x="22" y="12" width="136" height="7" rx="3" fill={accent} />
      <rect x="32" y="25" width="76" height="5" rx="2" fill="#3c4043" opacity=".75" />
      <rect x="32" y="33" width="52" height="3.5" rx="1.5" fill="#9aa0a6" />

      <rect x="22" y="48" width="136" height="28" rx="6" fill="#ffffff" />
      {variant === "feedback" ? (
        <>
          <rect x="32" y="54" width="60" height="4" rx="2" fill="#5f6368" opacity=".6" />
          {[0, 1, 2, 3, 4].map((i) => (
            <circle key={i} cx={40 + i * 22} cy="67" r="5" fill={i < 4 ? accent : "#dadce0"} opacity={i < 4 ? ".85" : "1"} />
          ))}
        </>
      ) : variant === "operations" ? (
        <>
          <rect x="32" y="54" width="116" height="4" rx="1.5" fill={accent} opacity=".28" />
          <rect x="32" y="61" width="54" height="4" rx="1.5" fill="#dadce0" />
          <rect x="94" y="61" width="22" height="4" rx="1.5" fill="#dadce0" />
          <rect x="124" y="61" width="24" height="4" rx="1.5" fill={accent} opacity=".55" />
          <rect x="32" y="68" width="48" height="4" rx="1.5" fill="#dadce0" />
          <rect x="124" y="68" width="24" height="4" rx="1.5" fill={accent} opacity=".55" />
        </>
      ) : variant === "education" ? (
        <>
          <circle cx="35" cy="59" r="4.5" fill={accent} />
          <rect x="46" y="56.5" width="70" height="4.5" rx="2" fill="#5f6368" opacity=".7" />
          <rect x="124" y="55" width="24" height="8" rx="4" fill={accent} opacity=".2" />
          <circle cx="35" cy="70" r="4" fill="none" stroke="#9aa0a6" strokeWidth="1.8" />
          <rect x="46" y="68" width="54" height="4" rx="2" fill="#dadce0" />
        </>
      ) : (
        <>
          <circle cx="35" cy="59" r="4" fill="none" stroke={accent} strokeWidth="2" />
          <rect x="46" y="56.5" width="84" height="4.5" rx="2" fill="#dadce0" />
          <circle cx="35" cy="69" r="4" fill="none" stroke="#bdc1c6" strokeWidth="1.8" />
          <rect x="46" y="66.5" width="66" height="4.5" rx="2" fill="#e8eaed" />
        </>
      )}

      <rect x="22" y="82" width="136" height="26" rx="6" fill="#ffffff" />
      <rect x="31" y="90" width="8" height="8" rx="2" fill="none" stroke={accent} strokeWidth="2" />
      <rect x="46" y="92" width="74" height="4.5" rx="2" fill="#dadce0" />
    </svg>
  );
}

const CATEGORY_LABEL: Record<string, string> = {
  events: "Events",
  feedback: "Feedback",
  operations: "Operations",
  education: "Quiz",
  hr: "HR",
};

export default function FormsApp({ app, route }: AppPageProps) {
  const parsed = parseFormsRoute(route);
  if (parsed.view === "respond" && parsed.formId) {
    return <RespondPage key={parsed.formId} formId={parsed.formId} query={parsed.query} />;
  }
  if (parsed.view === "editor" && parsed.formId) {
    return <FormWorkspace key={parsed.formId} formId={parsed.formId} initialTab={parsed.tab} backHref="#/forms" />;
  }
  return <FormsHome app={app} />;
}

function FormsHome({ app }: { app: AppPageProps["app"] }) {
  const t = useT();
  const { forms, refresh, error: listError } = useFormList();
  const [search, setSearch] = useState("");
  const [aiPrompt, setAiPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreateBlank = async () => {
    setBusy(true);
    setError(null);
    try {
      const [accentColor, backgroundColor] = ACCENT_SWATCHES[0];
      const created = await formsApi.create({
        title: t("forms.home.untitledTitle"),
        postSubmit: { confirmationMessage: t("forms.home.defaultConfirmation") },
        theme: { accentColor, backgroundColor },
        sections: [{ id: "sec-1", title: t("forms.builder.defaultSectionTitle", { num: "1" }), order: 0, nextAction: { kind: "submit" } }],
        questions: [blankQuestion("sec-1", t("forms.builder.defaultQuestionTitle"), t("forms.builder.optionDefault", { num: "1" }))],
      });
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
      refresh();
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

  const content = (
    <div className="fm-content">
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
                <AgentEntryMark size={14}/> {t("forms.home.aiDraftButton")}
              </button>
            </form>
          </div>

          {(error || listError) && <div className="fm-banner fm-banner-error" role="alert" style={{ marginBottom: 14 }}>{error || listError}</div>}

          <div className="fm-templates">
            <button type="button" className="fm-template-card" disabled={busy} onClick={() => void handleCreateBlank()}>
              <div className="fm-template-preview">
                <NewMark size={56}/>
              </div>
              <span className="fm-template-title">{t("forms.home.blankForm")}</span>
              <span className="fm-template-sub">{t("forms.home.blankSubtitle")}</span>
            </button>

            {formTemplates.map((tpl) => {
              const tplName = translateText(`forms.template.form.${tpl.id}.name`, tpl.name);
              const tplSub = translateText(`forms.template.form.${tpl.id}.subtitle`, CATEGORY_LABEL[tpl.category] ?? tpl.category);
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
                    <TemplateMiniature
                      accent={tpl.theme.accentColor}
                      bg={tpl.theme.backgroundColor}
                      variant={tpl.category}
                    />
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
            <div className="fm-empty">
              <h3>{t("forms.home.emptyList")}</h3>
              <span>{t("forms.home.emptyHint")}</span>
            </div>
          ) : (
            <div className="fm-grid">
              {filtered.map((item) => {
                const href = item.role === "respondent"
                  ? `#/forms/${encodeURIComponent(item.id)}/respond`
                  : `#/forms/${encodeURIComponent(item.id)}`;
                const cardStyle = item.themeAccentColor
                  ? ({ "--fm-card-accent": item.themeAccentColor } as CSSProperties)
                  : undefined;
                return (
                  <div key={item.id} className="fm-form-card" style={cardStyle}>
                    <a className="fm-form-card-top" href={href} tabIndex={-1} aria-hidden="true"><FormThumbnail id={item.fileId}><ProductIcon kind="forms" size={40}/></FormThumbnail></a>
                    <div className="fm-form-card-body">
                      <a className="fm-form-card-title" href={href}>{item.title}</a>
                      <div className="fm-form-card-meta">
                        <span className={`fm-badge fm-badge-${item.status}`}>{statusLabel(item.status)}</span>
                        {item.quizEnabled && <span className="fm-badge">{t("forms.badge.quiz")}</span>}
                        {typeof item.responseCount === "number" && (
                          <span>{t("forms.home.responseCount", { count: item.responseCount })}</span>
                        )}
                      </div>
                    </div>
                    <div className="fm-form-card-actions">
                      <a className="fm-btn fm-btn-sm" href={href}>
                        {item.role === "respondent" ? t("forms.action.fillForm") : t("forms.action.open")}
                      </a>
                      {item.baseFileId && (
                        <a className="fm-btn fm-btn-sm" href={`#/file/${encodeURIComponent(item.baseFileId)}`}>
                          <ProductIcon kind="base" size={12}/> {t("forms.action.smartTable")}
                        </a>
                      )}
                      {item.role === "editor" && (
                        <button
                          type="button"
                          className="fm-btn fm-btn-icon danger"
                          style={{ marginInlineStart: "auto" }}
                          aria-label={t("forms.action.delete")}
                          title={t("forms.action.delete")}
                          onClick={() => void handleDelete(item.id)}
                        >
                          <Trash2 size={14} />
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

  return (
    <PageSurface
      mode="workspace"
      app={app}
      className="fm-home"
      barSearch={<SurfaceSearchBox label={t("forms.home.searchPlaceholder")} value={search} onChange={setSearch}/>}
    >
      {content}
    </PageSurface>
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
  const [headerPicker, setHeaderPicker] = useState(false);
  const [liveTheme, setLiveTheme] = useState<FormTheme | null>(null);
  const [liveTitle, setLiveTitle] = useState<string | null>(null);
  const [responseCount, setResponseCount] = useState<number | null>(null);
  const [saveState, setSaveState] = useState<{ dirty: boolean; saving: boolean }>({ dirty: false, saving: false });
  const builder = useRef<FormBuilderHandle>(null);
  const sharing = useSharing();
  const target = { resolve: () => formDelivery(formId) };

  const handleDirtyChange = useCallback((dirty: boolean, saving: boolean) => {
    setSaveState({ dirty, saving });
  }, []);

  const [showThemeDrawer, setShowThemeDrawer] = useState(false);
  const [showPublish, setShowPublish] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset tab & transient state cleanly whenever formId or initialTab changes (prevents cross-form state bleed!)
  useEffect(() => {
    setTab(initialTab);
  }, [formId, initialTab]);

  useEffect(() => {
    let alive = true;
    setResult(null);
    setLiveTheme(null);
    setLiveTitle(null);
    setResponseCount(null);
    setShowThemeDrawer(false);
    setShowPublish(false);
    setError(null);
    void formsApi.get(formId).then(
      (res) => {
        if (!alive) return;
        setResult(res);
        if (res.form) {
          setLiveTheme(res.form.theme);
          setLiveTitle(res.form.title);
          if (res.canReadResponses) {
            void formsApi.summary(res.form.id).then((sum) => {
              if (alive) setResponseCount(sum.totalResponses);
            }).catch(() => undefined);
          }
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
  const effectiveTheme = liveTheme ?? form.theme;
  const fontClass = effectiveTheme.fontStyle === "formal"
    ? " fm-font-formal"
    : effectiveTheme.fontStyle === "playful"
      ? " fm-font-playful"
      : "";
  const style = {
    "--fm-accent": effectiveTheme.accentColor || "#673ab7",
    "--fm-bg": effectiveTheme.backgroundColor || "#f0ebf8",
  } as CSSProperties;

  const updateFormState = (updated: FormDefinition) => {
    setResult((prev) => (prev ? { ...prev, form: updated } : prev));
  };

  const afterSave = async (action: () => void) => {
    const current = builder.current;
    if (current && !(await current.savePendingChanges())) return;
    if (current && !builder.current) return;
    action();
  };

  const followLink = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!saveState.dirty || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const href = event.currentTarget.href;
    void afterSave(() => { window.location.href = href; });
  };

  const canSend = form.status === "published" && form.publishing.acceptingResponses && !saveState.dirty && !saveState.saving
    && sharing.actions(target).some((action) => action.id === "share.chat");
  const replyOnly = { resolve: async () => {
    const item = await formDelivery(formId);
    // Distribution can never attach the response table, even if the publication has since changed.
    return { title: item.title, publication: item.publication };
  } };
  const statusText = form.status === "published"
    ? t("forms.status.published")
    : form.status === "closed"
      ? t("forms.status.closed")
      : t("forms.status.draft");

  const editor = (
    <div className={`fm-shell fm-editor${fontClass}`} style={style}>
      <header className="fm-topbar">
        <div className="fm-topbar-row">
          <div className="fm-topbar-left">
            <a className="fm-btn fm-btn-icon" aria-label={t("forms.action.allForms")} title={t("forms.action.allForms")} href={backHref} onClick={followLink}>
              <ProductIcon kind="forms" size={36} />
            </a>
            <strong className="fm-topbar-title">{liveTitle ?? form.title}</strong>
            {(form.status !== "draft" || form.publishedAt) && <span className={`fm-badge fm-badge-${form.status}`}>{statusText}</span>}
            {result.canEdit && tab === "questions" && (
              <span className="fm-topbar-save-state">
                {saveState.saving
                  ? t("forms.builder.savingShort")
                  : saveState.dirty
                    ? t("forms.builder.unsavedShort")
                    : t("forms.builder.savedShort")}
              </span>
            )}
          </div>
          <div className="fm-topbar-actions">
            {result.canEdit && tab === "questions" && (
              <>
                <button type="button" className="fm-btn fm-btn-icon" aria-label={t("forms.action.save")} title={t("forms.action.save")} disabled={saveState.saving} onClick={() => builder.current?.save()}>
                  <CloudCheck />
                </button>
                <button type="button" className="fm-btn fm-btn-icon" aria-label={t("forms.builder.aiSuggest")} title={t("forms.builder.aiSuggest")} disabled={saveState.saving} onClick={() => builder.current?.suggest()}>
                  <AgentEntryMark size={18}/>
                </button>
              </>
            )}
            {result.canEdit && tab === "questions" && (
              <button
                type="button"
                className="fm-btn fm-btn-icon"
                aria-expanded={showThemeDrawer}
                aria-label={t("forms.builder.themeDrawerTitle")}
                title={t("forms.builder.themeDrawerTitle")}
                onClick={() => setShowThemeDrawer((v) => !v)}
              >
                <Palette size={18} />
              </button>
            )}
            <a className="fm-btn fm-btn-icon" aria-label={t("forms.action.smartTable")} title={t("forms.action.smartTable")} href={`#/file/${encodeURIComponent(form.baseFileId)}`} onClick={followLink}>
              <ProductIcon kind="base" size={22} />
            </a>
            <a className="fm-btn fm-btn-icon" aria-label={t("forms.action.preview")} title={t("forms.action.preview")} href={`#/forms/${encodeURIComponent(form.id)}/respond`} onClick={followLink}>
              <Eye />
            </a>
            {result.canEdit && <ShareButton sharing={sharing} target={target} beforeOpen={open => void afterSave(open)}/>}
            {result.canEdit && canSend && (
              <button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={sharing.busy}
                onClick={() => void sharing.open("chat", replyOnly)}>{t("forms.action.sendQuestionnaire")}</button>
            )}
            {result.canEdit && (
              <button type="button" className={canSend ? "fm-btn fm-btn-pill" : "fm-btn fm-btn-primary fm-btn-pill"} onClick={() => void afterSave(() => setShowPublish(true))}>
                {t(canSend ? "forms.action.publication" : "forms.action.publish")}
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
            onClick={() => void afterSave(() => setTab("responses"))}
          >
            <span>{t("forms.tabs.responses")}</span>
            {responseCount !== null && responseCount > 0 && (
              <span className="fm-tab-count">{responseCount}</span>
            )}
          </button>
          {result.canEdit && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === "settings"}
              className={`fm-tab${tab === "settings" ? " active" : ""}`}
              onClick={() => void afterSave(() => setTab("settings"))}
            >
              {t("forms.tabs.settings")}
            </button>
          )}
        </div>
      </header>

      <div className="fm-workspace-body">
        <div key={tab} className="fm-workspace-main">
          {tab === "questions" && (
            <FormBuilder
              ref={builder}
              key={form.id}
              form={form}
              canEdit={result.canEdit}
              liveTheme={effectiveTheme}
              onThemeChange={setLiveTheme}
              onTitlePreview={setLiveTitle}
              onDirtyChange={handleDirtyChange}
              onSaved={updateFormState}
            />
          )}
          {tab === "responses" && (
            <ResponsesTab
              key={form.id}
              form={form}
              canEdit={result.canEdit}
              onFormUpdated={updateFormState}
              onCountChange={setResponseCount}
            />
          )}
          {tab === "settings" && result.canEdit && (
            <FormSettingsTab key={form.id} form={form} onSaved={updateFormState} />
          )}
        </div>

        {/* Live Google Forms-style right-side Theme Drawer */}
        {showThemeDrawer && result.canEdit && tab === "questions" && (
          <aside className="fm-theme-drawer" aria-label={t("forms.builder.themeDrawerTitle")}>
            <div className="fm-theme-drawer-head">
              <h3><Palette size={17} /> {t("forms.builder.themeDrawerTitle")}</h3>
              <button type="button" className="fm-btn fm-btn-icon" aria-label={t("forms.action.close")} onClick={() => setShowThemeDrawer(false)}>
                <X size={16} />
              </button>
            </div>

            <div className="fm-col" style={{ gap: 8 }}>
              <strong style={{ fontSize: 13 }}>{t("forms.builder.themeColor")}</strong>
              <div className="fm-swatch-grid">
                {ACCENT_SWATCHES.map(([accent, bg]) => {
                  const selected = effectiveTheme.accentColor === accent;
                  return (
                    <button
                      key={accent}
                      type="button"
                      className={`fm-swatch${selected ? " active" : ""}`}
                      style={{ background: accent }}
                      aria-label={accent}
                      aria-pressed={selected}
                      onClick={() => setLiveTheme((prev) => ({ ...(prev ?? form.theme), accentColor: accent, backgroundColor: bg }))}
                    >
                      {selected && <Check size={14} />}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="fm-field" style={{ flex: "none" }}>
              <label htmlFor="fm-theme-font">{t("forms.builder.fontStyle")}</label>
              <SelectControl
                id="fm-theme-font"
                className="fm-select"
                value={effectiveTheme.fontStyle ?? "default"}
                onChange={(e) =>
                  setLiveTheme((prev) => ({
                    ...(prev ?? form.theme),
                    fontStyle: e.target.value as FormTheme["fontStyle"],
                  }))
                }
              >
                <option value="default">{t("forms.builder.fontDefault")}</option>
                <option value="formal">{t("forms.builder.fontFormal")}</option>
                <option value="playful">{t("forms.builder.fontPlayful")}</option>
              </SelectControl>
            </div>

            <div className="fm-field" style={{ flex: "none" }}>
              <div className="fm-row">
                <button type="button" className="fm-btn" onClick={() => setHeaderPicker(true)}>
                  {t(effectiveTheme.headerImagePart ? "forms.picture.replace" : "workspace.picture.choose")}
                </button>
                {effectiveTheme.headerImagePart && <button type="button" className="fm-btn" onClick={() => setLiveTheme({ ...effectiveTheme, headerImagePart: "" })}>{t("forms.picture.remove")}</button>}
              </div>
              <label htmlFor="fm-header-img-url">{t("forms.builder.headerImageLabel")}</label>
              <input
                id="fm-header-img-url"
                className="fm-input"
                placeholder={t("forms.builder.headerImagePlaceholder")}
                value={effectiveTheme.headerImageUrl ?? ""}
                onChange={(e) =>
                  setLiveTheme((prev) => ({
                    ...(prev ?? form.theme),
                    headerImagePart: "",
                    headerImageUrl: e.target.value,
                  }))
                }
              />
            </div>
          </aside>
        )}
      </div>

      {headerPicker && <FormPicture fileId={form.fileId} header onClose={() => setHeaderPicker(false)}
        onSelect={headerImagePart => setLiveTheme({ ...effectiveTheme, headerImagePart, headerImageUrl: "" })} />}
      {showPublish && (
        <PublishDialog
          key={form.id}
          form={form}
          onUpdated={updateFormState}
          onOpenCollaborators={result.canEdit ? () => void sharing.open("manage", target) : undefined}
          onClose={() => setShowPublish(false)}
        />
      )}

      {sharing.overlay}
    </div>
  );

  return (
    <PageSurface mode="file" app={appById("forms")} title={liveTitle ?? form.title} chrome={{ bar: false }}>
      {editor}
    </PageSurface>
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

  useEffect(() => {
    setQuiz(form.quizConfig);
    setPub(form.publishing);
    setPost(form.postSubmit);
  }, [form.id, form.version]);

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
    <div className="fm-canvas fm-settings">
      <div className="fm-card">
        <h2>{t("forms.settings.heading")}</h2>
        <div className="fm-setting-row">
          <label className="fm-setting-label" htmlFor="fm-set-make-quiz">
            {t("forms.settings.makeQuiz")}
            <span>{t("forms.settings.quizHint")}</span>
          </label>
          <input
            id="fm-set-make-quiz"
            type="checkbox"
            role="switch"
            className="fm-switch-input"
            checked={quiz.enabled}
            onChange={(e) => setQuiz((prev) => ({ ...prev, enabled: e.target.checked }))}
          />
        </div>
        {quiz.enabled && (
          <div className="fm-col" style={{ gap: 6 }}>
            <div className="fm-setting-row">
              <label className="fm-setting-label" htmlFor="fm-release-mode">{t("forms.settings.releaseMode")}</label>
              <SelectControl
                id="fm-release-mode"
                className="fm-select"
                style={{ maxWidth: 280 }}
                value={quiz.releaseMode}
                onChange={(e) => setQuiz((prev) => ({ ...prev, releaseMode: e.target.value as "immediately" | "after_review" }))}
              >
                <option value="immediately">{t("forms.settings.releaseImmediately")}</option>
                <option value="after_review">{t("forms.settings.releaseAfterReview")}</option>
              </SelectControl>
            </div>
            <div className="fm-setting-row">
              <label className="fm-setting-label" htmlFor="fm-set-pts">{t("forms.settings.showPointValues")}</label>
              <input
                id="fm-set-pts"
                type="checkbox"
                role="switch"
                className="fm-switch-input"
                checked={quiz.showPointValues}
                onChange={(e) => setQuiz((prev) => ({ ...prev, showPointValues: e.target.checked }))}
              />
            </div>
            <div className="fm-setting-row">
              <label className="fm-setting-label" htmlFor="fm-set-corr">{t("forms.settings.showCorrectAnswers")}</label>
              <input
                id="fm-set-corr"
                type="checkbox"
                role="switch"
                className="fm-switch-input"
                checked={quiz.showCorrectAnswers}
                onChange={(e) => setQuiz((prev) => ({ ...prev, showCorrectAnswers: e.target.checked }))}
              />
            </div>
          </div>
        )}
        <details>
          <summary>{t("forms.settings.responsesHeading")}<span>{t("forms.settings.responsesHint")}</span></summary>
          <div className="fm-setting-row">
            <label className="fm-setting-label" htmlFor="fm-identity-mode">{t("forms.settings.collectIdentity")}</label>
            <SelectControl
              id="fm-identity-mode"
              className="fm-select"
              style={{ maxWidth: 280 }}
              value={pub.collectIdentity}
              onChange={(e) => setPub((prev) => ({ ...prev, collectIdentity: e.target.value as IdentityCollectionMode }))}
            >
              <option value="verified">{t("forms.settings.identityVerified")}</option>
              <option value="respondent_input">{t("forms.settings.identityInput")}</option>
              <option value="do_not_collect">{t("forms.settings.identityNone")}</option>
            </SelectControl>
          </div>

          <div className="fm-setting-row">
            <label className="fm-setting-label" htmlFor="fm-set-anon">{t("forms.settings.anonymousInternal")}</label>
            <input
              id="fm-set-anon"
              type="checkbox"
              role="switch"
              className="fm-switch-input"
              checked={pub.anonymousInternal}
              onChange={(e) => setPub((prev) => ({ ...prev, anonymousInternal: e.target.checked }))}
            />
          </div>
          <div className="fm-setting-row">
            <label className="fm-setting-label" htmlFor="fm-set-limit1">{t("forms.settings.limitOneResponse")}</label>
            <input
              id="fm-set-limit1"
              type="checkbox"
              role="switch"
              className="fm-switch-input"
              checked={pub.limitOneResponse}
              onChange={(e) => setPub((prev) => ({ ...prev, limitOneResponse: e.target.checked }))}
            />
          </div>
          <div className="fm-setting-row">
            <label className="fm-setting-label" htmlFor="fm-set-edit">{t("forms.settings.allowEditAfterSubmit")}</label>
            <input
              id="fm-set-edit"
              type="checkbox"
              role="switch"
              className="fm-switch-input"
              checked={pub.allowEditAfterSubmit}
              onChange={(e) => setPub((prev) => ({ ...prev, allowEditAfterSubmit: e.target.checked }))}
            />
          </div>
          <div className="fm-setting-row">
            <label className="fm-setting-label" htmlFor="fm-set-shuffle">{t("forms.settings.shuffleQuestions")}</label>
            <input
              id="fm-set-shuffle"
              type="checkbox"
              role="switch"
              className="fm-switch-input"
              checked={Boolean(pub.shuffleQuestions)}
              onChange={(e) => setPub((prev) => ({ ...prev, shuffleQuestions: e.target.checked }))}
            />
          </div>
          <div className="fm-setting-row">
            <label className="fm-setting-label" htmlFor="fm-set-notify">{t("forms.settings.notifyOwners")}</label>
            <input
              id="fm-set-notify"
              type="checkbox"
              role="switch"
              className="fm-switch-input"
              checked={pub.notifyOwners}
              onChange={(e) => setPub((prev) => ({ ...prev, notifyOwners: e.target.checked }))}
            />
          </div>

          <div className="fm-row" style={{ gap: 16, paddingBlockStart: 8 }}>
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
        </details>
        <details>
          <summary>{t("forms.settings.postSubmitHeading")}<span>{t("forms.settings.postSubmitHint")}</span></summary>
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
          <div className="fm-setting-row">
            <label className="fm-setting-label" htmlFor="fm-set-copy">{t("forms.settings.sendResponseCopy")}</label>
            <input
              id="fm-set-copy"
              type="checkbox"
              role="switch"
              className="fm-switch-input"
              checked={post.sendCopyToRespondent}
              onChange={(e) => setPost((prev) => ({ ...prev, sendCopyToRespondent: e.target.checked }))}
            />
          </div>
          <div className="fm-setting-row">
            <label className="fm-setting-label" htmlFor="fm-set-another">{t("forms.settings.showSubmitAnother")}</label>
            <input
              id="fm-set-another"
              type="checkbox"
              role="switch"
              className="fm-switch-input"
              checked={post.showSubmitAnother}
              onChange={(e) => setPost((prev) => ({ ...prev, showSubmitAnother: e.target.checked }))}
            />
          </div>
        </details>
      </div>

      {notice && <div className="fm-banner fm-banner-success" role="status">{notice}</div>}
      {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}

      <div className="fm-row" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={busy} onClick={() => void handleSave()}>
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
