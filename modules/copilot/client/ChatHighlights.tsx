import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { highlightFormats, highlightSources, type ChatHighlight, type HighlightFormat, type HighlightPreferences } from "@open-workspace/copilot-contracts";

const labels = { direct: "copilot.highlight.direct", mention: "copilot.highlight.mention", thread: "copilot.highlight.thread" } as const;

export function HighlightSettings({ preferences }: { preferences: HighlightPreferences }) {
  const t = useT();
  const [sources, setSources] = useState(preferences.sources), [minutes, setMinutes] = useState(preferences.minutes);
  const [busy, setBusy] = useState(false), [status, setStatus] = useState(""), [error, setError] = useState("");
  async function save() {
    setBusy(true); setError(""); setStatus("");
    try {
      await callCapability("copilot.agent.highlights.configure", { sources, minutes, version: preferences.version });
      setStatus(t("copilot.highlight.saved"));
    } catch (failure) { setError(String(failure)); }
    finally { setBusy(false); }
  }
  return <details className="cp-call-settings"><summary>{t("copilot.highlight.settings")}</summary>
    <form className="cp-call-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset disabled={busy}>
        {highlightSources.map(source => <label key={source}><input type="checkbox" checked={sources.includes(source)} onChange={event =>
          setSources(event.target.checked ? [...sources, source] : sources.filter(value => value !== source))}/>{t(labels[source])}</label>)}
        <label>{t("copilot.highlight.frequency")}<select value={minutes} onChange={event => setMinutes(Number(event.target.value))}>
          {[1, 5, 15, 60].map(value => <option value={value} key={value}>{t("copilot.highlight.minutes", { count: value })}</option>)}
        </select></label>
        <button type="submit">{t("copilot.highlight.save")}</button>
      </fieldset>{status && <p role="status">{status}</p>}{error && <p role="alert">{error}</p>}
    </form>
  </details>;
}

const formats = { todo: "copilot.highlight.todo", doc: "copilot.highlight.doc", sheet: "copilot.highlight.sheet", slide: "copilot.highlight.slide" } as const;

export function HighlightCard({ id, items, revision, outputs, refresh }: { id: string; items: ChatHighlight[]; revision?: string; outputs?: { id: string; format: HighlightFormat }[]; refresh(): Promise<void> }) {
  const t = useT();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [format, setFormat] = useState<HighlightFormat>("todo"), [result, setResult] = useState<{ id: string; format: HighlightFormat }>();
  const saved = outputs?.find(item => item.format === format) ?? result;
  async function create() {
    setBusy(true); setError("");
    try {
      setResult(await callCapability("copilot.agent.highlight.create", { id, revision, ...(format === "todo" ? {} : { format }) }));
    } catch (failure) { setError(String(failure)); await refresh(); }
    finally { setBusy(false); }
  }
  async function hide(until: number) {
    setBusy(true); setError("");
    try { await callCapability("copilot.agent.highlight.hide", { id, until }); await refresh(); }
    catch (failure) { setError(String(failure)); }
    finally { setBusy(false); }
  }
  return <><ul>{items.map(item => <li key={item.route}><a href={"#" + item.route}><bdi>{item.author}</bdi></a> <bdi>{item.excerpt}</bdi></li>)}</ul>
    <button type="button" disabled={busy} onClick={() => void hide(Date.now() + 60 * 60_000)}>{t("copilot.highlight.snooze")}</button>
    <button type="button" disabled={busy} onClick={() => void hide(0)}>{t("copilot.highlight.dismiss")}</button>
    {revision && <div className="cp-highlight-output">
      <label>{t("copilot.highlight.output")} <select value={format} disabled={busy} onChange={event => { setFormat(event.target.value as HighlightFormat); setResult(undefined); }}>
        {highlightFormats.map(kind => <option key={kind} value={kind}>{t(formats[kind])}</option>)}
      </select></label>
      {saved ? <a href={(saved.format === "todo" ? "#/calendar/tasks/item/" : "#/file/") + encodeURIComponent(saved.id)}>{t("copilot.highlight.open")}</a>
        : <button type="button" disabled={busy} onClick={() => void create()}>{t("copilot.highlight.create")}</button>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </>;
}
