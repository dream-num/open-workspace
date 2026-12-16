import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useT } from "@open-workspace/client-core/i18n";
import { Dialog } from "@open-workspace/client-core/ui/Dialog";
import { ArrowUp, PenLine, Plus, RefreshCw, X } from "@open-workspace/client-core/ui/icons";
import type { FormQuestion } from "@open-workspace/forms-contracts";
import { formsApi } from "./api";
import { QuestionPreview, useQuestionTypeLabel } from "./BuilderDialogs";

// Each preview owns its request. Dismissing it unmounts this state, even if the model replies later.
function useGeneration<T>(load: () => Promise<T>, start: boolean) {
  const [result, setResult] = useState<T>();
  const [loading, setLoading] = useState(start);
  const [error, setError] = useState("");
  const started = useRef(false);
  const pending = useRef(false);
  const generate = async () => {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    setError("");
    try {
      setResult(await load());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setLoading(false);
    }
  };
  useEffect(() => {
    if (start && !started.current) {
      started.current = true;
      void generate();
    }
  }, []);
  return { result, loading, error, generate };
}

function Prompt({ inputRef, value, onChange, onSubmit, disabled, placeholder, limit = 1000, minLength = 1, retry, children }: {
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  disabled: boolean;
  placeholder: string;
  limit?: number;
  minLength?: number;
  retry?: boolean;
  children?: ReactNode;
}) {
  const t = useT();
  const canSubmit = !disabled && (retry || value.trim().length >= minLength);
  const action = retry ? t("forms.ai.regenerate") : t("forms.builder.generate");
  return (
    <form className="fm-ai-prompt" onSubmit={(event) => { event.preventDefault(); if (canSubmit) onSubmit(); }}>
      <AgentEntryMark size={20} />
      <textarea ref={inputRef} aria-label={placeholder} autoFocus={!inputRef} rows={1} placeholder={placeholder} value={value} maxLength={limit}
        readOnly={disabled} onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />
      {children}
      <button className="fm-btn fm-btn-icon fm-btn-primary" type="submit" aria-label={action} title={action}
        disabled={!canSubmit}>
        {retry ? <RefreshCw size={20} /> : <ArrowUp size={20} />}
      </button>
    </form>
  );
}

export function DraftDialog({ initialPrompt = "", initialQuiz = false, onClose }: {
  initialPrompt?: string;
  initialQuiz?: boolean;
  onClose: (prompt: string, quiz: boolean) => void;
}) {
  const t = useT();
  const typeLabel = useQuestionTypeLabel();
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [prompt, setPrompt] = useState(initialPrompt);
  const [quiz, setQuiz] = useState(initialQuiz);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const { result, loading, error, generate } = useGeneration(async () => {
    setCreateError("");
    const { draft } = await formsApi.aiDraft({ prompt: prompt.trim(), quiz });
    return { draft, prompt: prompt.trim(), quiz };
  }, !!initialPrompt);
  const draft = result?.draft;
  const current = result && result.prompt === prompt.trim() && result.quiz === quiz;
  const accept = async () => {
    if (!draft || !current || loading || creating) return;
    setCreating(true);
    setCreateError("");
    try {
      const { title, description, questions, sections, isQuiz } = draft;
      const created = await formsApi.create({
        title, description, questions, sections, fromAiDraft: true,
        ...(isQuiz ? { quizConfig: { enabled: true, releaseMode: "after_review" } } : {}),
      });
      window.location.hash = `#/forms/${encodeURIComponent(created.id)}`;
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
      setCreating(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !creating) onClose(prompt, quiz); }}
      title={draft || loading ? t("forms.home.aiReview") : t("forms.ai.newForm")} closeLabel={creating ? undefined : t("forms.action.close")}
      className="fm-builder-dialog fm-draft-dialog" initialFocus={promptRef}
      actions={draft && (
        <>
          <button type="button" className="fm-btn fm-btn-ghost" disabled={creating}
            onClick={() => onClose(prompt, quiz)}>{t("forms.ai.discard")}</button>
          <button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={!current || loading || creating}
            onClick={() => void accept()}>{creating ? t("forms.home.creating") : t("forms.home.create")}</button>
        </>
      )}>
      <Prompt inputRef={promptRef} value={prompt} onChange={setPrompt} onSubmit={generate} disabled={loading || creating} limit={4000} minLength={3}
        placeholder={t("forms.home.aiPromptPlaceholder")} retry={current}>
        <label className="fm-row">
          <input type="checkbox" checked={quiz} disabled={loading || creating} onChange={(e) => setQuiz(e.target.checked)} />
          {t("forms.badge.quiz")}
        </label>
      </Prompt>
      {loading && <div role="status">{t("forms.builder.generating")}</div>}
      {(error || createError) && <div role="alert" className="fm-banner fm-banner-error">{error || createError}</div>}
      {!draft && !loading && !error && (
        <div className="fm-ai-examples">
          {[t("forms.ai.event"), t("forms.ai.feedback")].map((example) => (
            <button key={example} type="button" className="fm-btn" onClick={() => { setPrompt(example); promptRef.current?.focus(); }}>{example}</button>
          ))}
        </div>
      )}
      {draft && (
        <div className="fm-draft-content" key={draft.title}>
          <header>
            <h3>{draft.title}</h3>
            {draft.description && <p>{draft.description}</p>}
          </header>
          {draft.sections.map((section) => (
            <section key={section.id}>
              {section.title && <h4>{section.title}</h4>}
              {section.description && <p>{section.description}</p>}
              {draft.questions.filter((q) => q.sectionId === section.id).map((q) => (
                <QuestionPreview key={q.id} question={q} type={typeLabel(q.type)} />
              ))}
            </section>
          ))}
        </div>
      )}
    </Dialog>
  );
}

type Suggest = (goal?: string, questionId?: string) => ReturnType<typeof formsApi.aiSuggest>;

interface InlineProps {
  suggest: Suggest;
  onClose: () => void;
}

function Dismiss({ onClose }: Pick<InlineProps, "onClose">) {
  const t = useT();
  return (
    <button className="fm-btn fm-btn-icon" type="button" onClick={onClose}
      title={t("forms.ai.discard")} aria-label={t("forms.ai.discard")}><X size={20} /></button>
  );
}

export function QuestionSuggestions({ suggest, onClose, onInsert, automatic }: InlineProps & {
  onInsert: (questions: FormQuestion[]) => void;
  automatic: boolean;
}) {
  const t = useT();
  const typeLabel = useQuestionTypeLabel();
  const [goal, setGoal] = useState("");
  const [excluded, setExcluded] = useState<string[]>([]);
  const { result, loading, error, generate } = useGeneration(async () => {
    const { questions } = await suggest(goal.trim() || undefined);
    if (!questions.length) throw new Error(t("forms.builder.noQuestions"));
    setExcluded([]);
    return { questions, goal: goal.trim() };
  }, automatic);
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    panel.current?.scrollIntoView({ block: "nearest" });
  }, [result, error]);
  const current = result && result.goal === goal.trim();
  const selected = result?.questions.filter((q) => !excluded.includes(q.id)) ?? [];
  return (
    <section className="fm-ai-inline" ref={panel} aria-label={t("forms.builder.aiWrite")}
      onKeyDown={(e) => { if (e.key === "Escape" && !e.nativeEvent.isComposing) onClose(); }}>
      <div className="fm-row-nowrap">
        <Prompt value={goal} onChange={setGoal} onSubmit={generate} disabled={loading}
          placeholder={automatic ? t("forms.builder.aiSuggest") : t("forms.builder.aiPrompt")} retry={current || (automatic && !goal.trim())} />
        {!result && (loading || error) && <Dismiss onClose={onClose} />}
      </div>
      {loading && <div role="status">{t("forms.builder.generating")}</div>}
      {error && <div role="alert" className="fm-banner fm-banner-error">{error}</div>}
      {result && (
        <>
          <div className="fm-ai-list">
            {result.questions.map((q) => (
              <label key={q.id} className="fm-question-pick">
                <input type="checkbox" aria-label={q.title} checked={!excluded.includes(q.id)} disabled={loading}
                  onChange={(e) => setExcluded(e.target.checked ? excluded.filter((id) => id !== q.id) : [...excluded, q.id])} />
                <QuestionPreview question={q} type={typeLabel(q.type)} />
              </label>
            ))}
          </div>
          <div className="fm-row fm-ai-actions">
            <button type="button" className="fm-btn fm-btn-ghost" onClick={onClose}>{t("forms.ai.discard")}</button>
            <button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={loading || !current || !selected.length}
              onClick={() => onInsert(selected)}>{t("forms.ai.insert", { count: String(selected.length) })}</button>
          </div>
        </>
      )}
    </section>
  );
}

export function OptionSuggestions({ suggest, onClose, questionId, onAdd }: InlineProps & {
  questionId: string;
  onAdd: (labels: string[]) => void;
}) {
  const t = useT();
  const [goal, setGoal] = useState("");
  const [editing, setEditing] = useState(false);
  const [added, setAdded] = useState<string[]>([]);
  const { result, loading, error, generate } = useGeneration(async () => {
    const { options } = await suggest(goal.trim() || undefined, questionId);
    if (!options?.length) throw new Error(t("forms.builder.noOptions"));
    setEditing(false);
    setAdded([]);
    return { options, goal };
  }, true);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!editing || loading) panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "nearest" });
  }, [result, error, editing, loading, added]);
  const close = () => {
    if (editing && !loading) {
      setGoal(result?.goal ?? "");
      setEditing(false);
      return;
    }
    onClose();
  };
  const labels = result?.options.filter((label) => !added.includes(label)) ?? [];
  const add = (choices: string[]) => {
    onAdd(choices);
    if (labels.length === choices.length) onClose();
    else setAdded([...added, ...choices]);
  };
  return (
    <div ref={panel} tabIndex={-1} className="fm-row fm-ai-options" role="group" aria-label={t("forms.builder.aiOptions")}
      onKeyDown={(e) => { if (e.key === "Escape" && !e.nativeEvent.isComposing) close(); }}>
      {error && <span role="alert">{error}</span>}
      {loading ? <span role="status">{t("forms.builder.generating")}</span> : editing ? (
        <Prompt value={goal} onChange={setGoal} onSubmit={generate} disabled={loading}
          placeholder={t("forms.builder.optionPrompt")} />
      ) : (
        <>
          <AgentEntryMark size={20} />
          {labels.map((label) => (
            <button className="fm-btn fm-btn-pill fm-btn-sm" type="button" key={label} onClick={() => add([label])}>
              <Plus size={16} />{label}
            </button>
          ))}
        </>
      )}
      <div className="fm-row-nowrap fm-option-actions">
        {!loading && !editing && (
          <>
            {labels.length > 1 && (
              <button className="fm-btn fm-btn-ghost fm-btn-sm" type="button" onClick={() => add(labels)}>{t("forms.ai.addAll")}</button>
            )}
            <button className="fm-btn fm-btn-icon" type="button" title={t("forms.ai.regenerate")}
              aria-label={t("forms.ai.regenerate")} onClick={() => void generate()}><RefreshCw size={20} /></button>
            <button className="fm-btn fm-btn-icon" type="button" title={t("forms.builder.optionPrompt")}
              aria-label={t("forms.builder.optionPrompt")} onClick={() => setEditing(true)}><PenLine size={20} /></button>
          </>
        )}
        <Dismiss onClose={close} />
      </div>
    </div>
  );
}
