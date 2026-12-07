import { useEffect, useRef, useState, type FormEvent } from "react";
import { routes } from "@open-workspace/core/api";
import type { Availability, CatalogEntry } from "@open-workspace/core/capability";
import { finished, type TaskView } from "@open-workspace/core/task";
import { translationCapabilities, type TranslateDocumentInput } from "@open-workspace/core/translation";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { localeNames, translate, useLocale, useT } from "@open-workspace/client-core/i18n";
import { can } from "@open-workspace/client-core/model";
import "./translation.css";

const capability = translationCapabilities.document.id;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export function TranslateDialog({ file, flush, onClose }: EditorDialogProps) {
  const locale = useLocale();
  const t = useT();
  const [name, setName] = useState(() => t("office.translation.copy", { name: file.name }));
  const [target, setTarget] = useState("");
  const [glossary, setGlossary] = useState("");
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
      const answer = await fetch(routes.capabilities, { cache: "no-store", signal: controller.signal });
      if (!answer.ok) throw new Error(translate("office.translation.catalogError", locale));
      const entries: CatalogEntry[] = await answer.json();
      const offered = entries.find(entry => entry.id === capability);
      if (!controller.signal.aborted) setAvailability(offered?.availability ?? { state: "not_enabled" });
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted) setAvailability({ state: "unavailable", reason: messageOf(cause) });
    });
    return () => controller.abort();
  }, [locale, check]);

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
    let to: string;
    try {
      [to] = Intl.getCanonicalLocales(target.trim());
      if (!to) throw new Error();
    } catch {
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
      <label>{t("office.translation.title")}<input value={name} maxLength={200} onChange={event => setName(event.target.value)}/></label>
      <label>{t("office.translation.language")}<input list="office-translation-languages" value={target} required autoComplete="off" placeholder={t("office.translation.languageExample")}
        onChange={event => setTarget(event.target.value)}/></label>
      <datalist id="office-translation-languages">{Object.entries(localeNames).map(([tag, label]) =>
        <option key={tag} value={tag}>{label}</option>)}</datalist>
      <label>{t("office.translation.glossary")}<input value={glossary} onChange={event => setGlossary(event.target.value)}/></label>
      {!access && <p className="office-translation-status" role="status">{t("workspace.askForAccess")}</p>}
      {access && availability && !ready && <p className="office-translation-status" role="status">{availability.reason ?? t("office.translation.unavailable")}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={starting} onClick={onClose}>{t("workspace.cancel")}</button>
        {availability && !ready && access && <button type="button" className="secondary" onClick={() => setCheck(value => value + 1)}>{t("office.translation.check")}</button>}
        <button className="primary" type="submit" disabled={!ready || starting || !target.trim()}>{t("office.translation.submit")}</button>
      </div>
    </form>}
  </Dialog>;
}
