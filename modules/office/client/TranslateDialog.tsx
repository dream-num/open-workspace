import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { Availability } from "@open-workspace/core/capability";
import type { GlossarySummary } from "@open-workspace/core/glossaries";
import { administers } from "@open-workspace/core/organization";
import { finished, type TaskView } from "@open-workspace/core/task";
import { translationCapabilities, type TranslateDocumentInput } from "@open-workspace/core/translation";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability, capabilityAvailability } from "@open-workspace/client-core/capabilities";
import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { translate, useLocale, useT } from "@open-workspace/client-core/i18n";
import { can } from "@open-workspace/client-core/model";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./translation.css";

const capability = translationCapabilities.document.id;
const glossaryListCapability = translationCapabilities.glossaries.id;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Standard BCP-47 target languages offered in the translation dropdown (aligned with provider tags). */
const TARGET_LANGUAGES = [
  "en",
  "zh-CN",
  "zh-Hant",
  "ja",
  "ko",
  "fr",
  "de",
  "es",
  "pt-BR",
  "it",
  "ru",
  "ar",
  "nl",
  "pl",
  "sv",
  "tr",
  "vi",
  "th",
  "id",
  "hi",
  "uk",
  "he",
] as const;

function languageLabel(tag: string, locale: string): string {
  try {
    const names = new Intl.DisplayNames([locale], { type: "language" });
    const display = names.of(tag);
    if (display && display !== tag) return display;
  } catch {
    // Fall back to raw BCP-47 tag if Intl.DisplayNames is unavailable.
  }
  return tag;
}

export function TranslateDialog({ file, flush, onClose }: EditorDialogProps) {
  const locale = useLocale();
  const t = useT();
  const who = useSession();
  const isAdmin = Boolean(who?.principal?.scopes.includes("admin") || administers(who?.principal?.workspace?.role));

  const [name, setName] = useState(() => t("office.translation.copy", { name: file.name }));
  const [target, setTarget] = useState("");
  const [glossary, setGlossary] = useState("");
  const [glossaryQuery, setGlossaryQuery] = useState("");
  const [allGlossaries, setAllGlossaries] = useState<GlossarySummary[]>([]);
  const [matchingGlossaries, setMatchingGlossaries] = useState<GlossarySummary[]>([]);
  const [loadingGlossaries, setLoadingGlossaries] = useState(false);
  const [availability, setAvailability] = useState<Availability>();
  const [starting, setStarting] = useState(false);
  const submitting = useRef(false);
  const lastSubmission = useRef<{ payload: string; key: string } | undefined>(undefined);
  const [task, setTask] = useState<TaskView>();
  const [taskId, setTaskId] = useState<string>();
  const [error, setError] = useState("");
  const [check, setCheck] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const offered = await capabilityAvailability(capability, { refresh: check > 0 }).catch(() => {
        throw new Error(translate("office.translation.catalogError", locale));
      });
      if (!controller.signal.aborted) setAvailability(offered ?? { state: "not_enabled" });
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted) setAvailability({ state: "unavailable", reason: messageOf(cause) });
    });
    return () => controller.abort();
  }, [locale, check]);

  // Discover once whether the organization configures any glossaries at all; hide the optional field when empty.
  useEffect(() => {
    let active = true;
    void callCapability<{ glossaries: GlossarySummary[] }>(glossaryListCapability, { limit: 100 }).then(
      (res) => {
        if (!active) return;
        const list = Array.isArray(res?.glossaries) ? res.glossaries : [];
        setAllGlossaries(list);
        setMatchingGlossaries(list);
      },
      () => {
        if (active) setAllGlossaries([]);
      },
    );
    return () => { active = false; };
  }, []);

  const hasOrgGlossaries = allGlossaries.length > 0;

  // Query server-side glossaries whenever target language or search query changes.
  useEffect(() => {
    if (!hasOrgGlossaries) return;
    let active = true;
    const timer = window.setTimeout(() => {
      setLoadingGlossaries(true);
      const filter: { to?: string; query?: string; limit: number } = { limit: 50 };
      if (target) filter.to = target;
      if (glossaryQuery.trim()) filter.query = glossaryQuery.trim();
      void callCapability<{ glossaries: GlossarySummary[] }>(glossaryListCapability, filter).then(
        (res) => {
          if (!active) return;
          const list = Array.isArray(res?.glossaries) ? res.glossaries : [];
          setMatchingGlossaries(list);
          setGlossary((current) => (current && !list.some((item) => item.id === current) ? "" : current));
          setLoadingGlossaries(false);
        },
        () => {
          if (active) setLoadingGlossaries(false);
        },
      );
    }, glossaryQuery.trim() ? 150 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [hasOrgGlossaries, target, glossaryQuery]);

  const languageOptions = useMemo(() => {
    const tags = new Set<string>(TARGET_LANGUAGES);
    for (const item of allGlossaries) tags.add(item.to);
    return [...tags].map((tag) => ({ value: tag, label: languageLabel(tag, locale) }));
  }, [allGlossaries, locale]);

  useEffect(() => {
    if (!taskId) return;
    let active = true;
    let timer: number;
    async function poll() {
      try {
        const view = await callCapability<TaskView>("workspace.task.get", { id: taskId });
        if (!active) return;
        setError("");
        setTask(view);
        if (finished(view.state)) lastSubmission.current = undefined;
        else timer = window.setTimeout(poll, 1000);
      } catch (cause) {
        if (active) setError(messageOf(cause));
      }
    }
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [taskId, check]);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || taskId || !can(file, "canDuplicate") || availability?.state !== "ready") return;
    const to = target.trim();
    if (!to) {
      setError(t("office.translation.invalidLanguage"));
      return;
    }
    submitting.current = true;
    setStarting(true);
    setError("");
    try {
      await flush();
      const input: TranslateDocumentInput = { id: file.id, to };
      if (name.trim()) input.name = name.trim();
      if (glossary.trim()) input.glossary = glossary.trim();
      // An interrupted response can leave a live task. The same request resumes that task.
      const payload = JSON.stringify(input);
      if (lastSubmission.current?.payload !== payload) lastSubmission.current = { payload, key: crypto.randomUUID() };
      const created = await callCapability<TaskView>(capability, input, { idempotencyKey: lastSubmission.current.key });
      setTask(created);
      setTaskId(created.id);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      submitting.current = false;
      setStarting(false);
    }
  }

  const output = task?.output as { id?: string; name?: string } | undefined;
  const done = task?.state === "done" && typeof output?.id === "string";
  const failure = task && finished(task.state) && !done;
  const access = can(file, "canDuplicate");
  const ready = availability?.state === "ready" && access;
  const title = file.kind === "sheet" ? "office.translation.sheet" : file.kind === "slide" ? "office.translation.slide" : "office.translation.document";
  const showAdminLink = isAdmin && (availability?.state === "not_enabled" || availability?.state === "not_configured");

  return <Dialog className="office-translation" title={t(title)} onClose={() => { if (!submitting.current) onClose(); }}>
    {taskId ? <>
      {done ? <p className="office-translation-status office-translation-done" role="status"><a href={`#/file/${encodeURIComponent(output.id!)}`}>{output.name || t("office.translation.open")}</a></p>
        : failure ? <p className="error" role="alert">{task.error?.message ?? t("office.translation.stopped")}</p>
          : <p className="office-translation-status" role="status">{task?.waitingFor ?? t("office.translation.progress")}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {error && <button type="button" className="secondary" onClick={() => setCheck(value => value + 1)}>{t("office.translation.check")}</button>}
        {failure && <button type="button" className="secondary" onClick={() => { setTaskId(undefined); setTask(undefined); setError(""); }}>{t("workspace.tryAgain")}</button>}
        <button type="button" className="text-button" onClick={onClose}>{t("workspace.close")}</button>
      </div>
    </> : <form onSubmit={send}>
      <label>
        <span>{t("office.translation.title")}</span>
        <input value={name} maxLength={200} onChange={event => setName(event.target.value)}/>
      </label>

      <label>
        <span>{t("office.translation.language")}</span>
        <SelectControl className="ow-ui-select" value={target} required onChange={event => setTarget(event.target.value)}>
          <option value="">{t("office.translation.chooseLanguage")}</option>
          {languageOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </SelectControl>
      </label>

      {hasOrgGlossaries && <div className="office-translation-glossary">
        <label>
          <span>{t("office.translation.glossary")}</span>
          <input
            type="search"
            value={glossaryQuery}
            placeholder={t("office.translation.glossarySearch")}
            aria-label={t("office.translation.glossarySearch")}
            onChange={event => setGlossaryQuery(event.target.value)}
          />
        </label>
        <SelectControl
          className="ow-ui-select"
          aria-label={t("office.translation.glossary")}
          value={glossary}
          disabled={loadingGlossaries}
          onChange={event => {
            const chosen = event.target.value;
            setGlossary(chosen);
            const found = matchingGlossaries.find((item) => item.id === chosen);
            if (found && !target) setTarget(found.to);
          }}
        >
          <option value="">{t("office.translation.glossaryNone")}</option>
          {matchingGlossaries.map((item) => (
            <option key={item.id} value={item.id}>
              {t("office.translation.glossaryOption", { id: item.id, from: item.from, to: item.to, count: item.termCount })}
            </option>
          ))}
        </SelectControl>
        {!loadingGlossaries && matchingGlossaries.length === 0 && (
          <small className="office-translation-hint">{t("office.translation.glossaryEmpty")}</small>
        )}
      </div>}

      {!access && <p className="office-translation-status" role="status">{t("workspace.askForAccess")}</p>}
      {access && availability && !ready && <p className="office-translation-status" role="status">
        <span>{availability.reason ?? t("office.translation.unavailable")}</span>
        {showAdminLink && <>
          {" "}
          <a href="#/admin/models" onClick={onClose}>{t("office.tools.openModelsAdmin")}</a>
        </>}
      </p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={starting} onClick={onClose}>{t("workspace.cancel")}</button>
        {availability && !ready && access && <button type="button" className="secondary" onClick={() => setCheck(value => value + 1)}>{t("office.translation.check")}</button>}
        <button className="primary" type="submit" disabled={!ready || starting || !target.trim()}>{t("office.translation.submit")}</button>
      </div>
    </form>}
  </Dialog>;
}
