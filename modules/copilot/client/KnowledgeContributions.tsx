import { useEffect, useState, type FormEvent } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { conversationRoute, documentRoute } from "@open-workspace/core/navigation";
import { speakerRelation, type KnowledgeContribution, type KnowledgeContributions as Page } from "@open-workspace/core/knowledge";

function href({ source }: KnowledgeContribution) {
  const anchor = source.passage?.anchor;
  if (anchor?.kind === "message") return "#" + conversationRoute(anchor.conversation, anchor.thread, source.resource.id);
  if (anchor?.kind === "minutes") return anchor.href;
  if (source.resource.type === FILE_RESOURCE_TYPE) return "#" + documentRoute(source.resource.id);
}

export function KnowledgeContributions() {
  const t = useT();
  const [mine, setMine] = useState<Page>();
  const [words, setWords] = useState("");
  const [found, setFound] = useState<Page>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void callCapability<Page>("knowledge.expertise.mine").then(page => { if (current) setMine(page); }, failure => {
      if (current && !(failure instanceof CapabilityRefusal && ["not_found", "not_enabled", "forbidden"].includes(failure.code))) setError(errorText(failure));
    });
    return () => { current = false; };
  }, []);
  async function correct(entry: KnowledgeContribution) {
    setBusy(true); setError("");
    try {
      const { hidden } = await callCapability<{ hidden: boolean }>("knowledge.expertise.correct", { relation: entry.relation, hidden: !entry.hidden });
      setMine(page => page && { ...page, entries: page.entries.map(item => item.relation === entry.relation ? { ...item, hidden } : item) });
      setFound(undefined);
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  async function more() {
    if (!mine?.nextCursor) return;
    setBusy(true); setError("");
    try {
      const next = await callCapability<Page>("knowledge.expertise.mine", { cursor: mine.nextCursor });
      setMine({ ...next, entries: [...mine.entries, ...next.entries] });
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  async function search(event: FormEvent) {
    event.preventDefault();
    if (!words.trim()) return;
    setBusy(true); setError(""); setFound(undefined);
    try { setFound(await callCapability<Page>("knowledge.expertise.search", { query: words.trim() })); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  function source(entry: KnowledgeContribution) {
    const url = href(entry);
    const label = url ? <a href={url}>{entry.subject}</a> : entry.subject;
    return entry.role === speakerRelation ? <>{t("copilot.knowledge.confirmedSpeaker")} {label}</> : label;
  }
  if (!mine?.enabled && !error) return null;
  return <section className="cp-memory" aria-label={t("copilot.knowledge.contributions")}>
    <h3>{t("copilot.knowledge.contributions")}</h3>
    {error && <p className="cp-error" role="alert">{error}</p>}
    {mine?.enabled && <>
      <p>{t("copilot.knowledge.explanation")}</p>
      {mine.entries.length === 0 && <p>{t("copilot.knowledge.noContributions")}</p>}
      <ul>{mine.entries.map(entry => <li key={entry.relation}>{source(entry)}
        <button type="button" className="secondary" disabled={busy} onClick={() => void correct(entry)}>
          {t(entry.hidden ? "copilot.knowledge.include" : "copilot.knowledge.exclude")}</button></li>)}</ul>
      {mine.nextCursor && <button type="button" className="secondary" disabled={busy} onClick={() => void more()}>{t("copilot.knowledge.more")}</button>}
      <form onSubmit={search}><label>{t("copilot.knowledge.find")}<input value={words} disabled={busy} onChange={event => { setWords(event.target.value); setFound(undefined); }}/></label>
        <button type="submit" className="secondary" disabled={busy || !words.trim()}>{t("copilot.knowledge.search")}</button></form>
      {found?.enabled && (found.entries.length ? <ul>{found.entries.map(entry => <li key={entry.relation}>{entry.person.name} · {source(entry)}</li>)}</ul>
        : <p role="status">{t("copilot.knowledge.noMatches")}</p>)}
    </>}
  </section>;
}
