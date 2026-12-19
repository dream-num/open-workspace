import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import type { OntologyMappingState, TopicSuggestions } from "@open-workspace/core/knowledge";
import { conversationRoute } from "@open-workspace/core/navigation";

export default function RecurringTopics({ workspace, revision, dirty, onDraft }: { workspace: string; revision: number; dirty: boolean; onDraft(state: OntologyMappingState): void }) {
  const t = useT();
  const [page, setPage] = useState<TopicSuggestions>(), [failure, setFailure] = useState(""), [busy, setBusy] = useState(false);
  const [after, setAfter] = useState<string>(), [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    setPage(undefined); setFailure("");
    void callCapability<TopicSuggestions>("knowledge.ontology.suggestions", { after }).then(result => {
      if (current) setPage(result);
    }, reason => { if (current) setFailure(errorText(reason)); });
    return () => { current = false; };
  }, [workspace, after, refresh]);
  async function draft(label: string) {
    setBusy(true); setFailure("");
    try { onDraft(await callCapability<OntologyMappingState>("knowledge.ontology.propose", { label, expectedWorkspace: workspace, expectedRevision: revision })); }
    catch (reason) { setPage(undefined); setFailure(errorText(reason)); }
    finally { setBusy(false); }
  }
  return <section className="ad-card" aria-label={t("admin.mappings.recurring")}>
    <h3>{t("admin.mappings.recurring")}</h3>
    {failure && <p role="alert">{failure}</p>}
    {!page && !failure && <LoadingBar label={t("admin.loading")}/>}
    {page && <>{!page.enabled || !page.suggestions.length ? <p>{t("admin.mappings.noTopics")}</p> : <ul>{page.suggestions.map(topic => <li key={topic.label}>
      <strong>{topic.label}</strong> <span>{t("admin.mappings.topicCount", { count: topic.count })}</span>
      <ul>{topic.evidence.map((source, index) => {
        const anchor = source.passage?.anchor;
        if (anchor?.kind !== "message") return null;
        return <li key={source.resource.id}><a href={"#" + conversationRoute(anchor.conversation, anchor.thread, source.resource.id)}>{t("admin.mappings.topicSource", { index: index + 1 })}</a></li>;
      })}</ul>
      <button type="button" className="ad-button" disabled={dirty || busy} onClick={() => void draft(topic.label)}>{t("admin.mappings.prepareType")}</button>
    </li>)}</ul>}</>}
    {dirty && <p>{t("admin.mappings.saveFirst")}</p>}
    <button type="button" className="ad-button" disabled={busy} onClick={() => { setAfter(undefined); setRefresh(n => n + 1); }}>{t("admin.mappings.refreshTopics")}</button>
    {page?.nextAfter && <button type="button" className="ad-button" disabled={busy} onClick={() => setAfter(page.nextAfter)}>{t("admin.mappings.moreTopics")}</button>}
  </section>;
}
