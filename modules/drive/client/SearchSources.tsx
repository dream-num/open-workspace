import { useEffect, useRef, useState } from "react";
import { AiReportProblemMenu } from "@open-workspace/client-core/AiReportProblemItem";
import { appById, appName } from "@open-workspace/client-core/apps";
import { callCapability, capabilityAvailability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { PassageLinks } from "@open-workspace/client-core/knowledge";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, ProductIcon } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Bolt, Check } from "@open-workspace/client-core/ui/icons";
import type { KnowledgeAnswer, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { excludedSources } from "./search";

const overviewApps = ["drive", "mail", "chat", "calendar"];

export function useSearchSources(scope?: string) {
  const [available, setAvailable] = useState<string[]>([]);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [answerReady, setAnswerReady] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setAvailable([]); setExcluded([]); setFailed(false); setAnswerReady(false);
    if (!scope) return;
    let live = true;
    void capabilityAvailability("knowledge.answer").then(availability => {
      if (live) setAnswerReady(availability?.state === "ready");
    }, () => {});
    void Promise.all([
      callCapability<{ sources: { module: string }[] }>("knowledge.source.list"),
      excludedSources(scope).catch(() => { if (live) setFailed(true); return overviewApps.slice(1); }),
    ]).then(([{ sources }, disabled]) => {
      if (!live) return;
      setAvailable(overviewApps.filter(id => appById(id) && sources.some(source => source.module === id)));
      setExcluded(disabled);
    }, () => {});
    return () => { live = false; };
  }, [scope]);

  function toggle(id: string) {
    if (!scope || id === "drive") return;
    const next = excluded.includes(id) ? excluded.filter(item => item !== id) : [...excluded, id];
    setExcluded(next);
    void excludedSources(scope, next).catch(() => setFailed(true));
  }
  return { available, answerReady, enabled: available.filter(id => !excluded.includes(id)), toggle, failed };
}

export function SourceMenu({ sources }: { sources: ReturnType<typeof useSearchSources> }) {
  const t = useT();
  return <section className="dr-source-menu" aria-label={t("drive.find.overview")}>
    <strong>{t("drive.find.overview")}</strong>
    <p>{t("drive.find.sourcesHint")}</p>
    {sources.available.map(id => <button key={id} type="button" role="checkbox" disabled={id === "drive"}
      aria-checked={sources.enabled.includes(id)} onClick={() => sources.toggle(id)}>
      <ProductIcon kind={id} size={20}/>{appName(appById(id)!)}{sources.enabled.includes(id) && <Check size={20}/>}
    </button>)}
    {sources.failed && <p role="alert">{t("drive.find.notSaved")}</p>}
  </section>;
}

// Only an explicit request sends evidence to the model. Never run an unrestricted search if sources are empty.
export function Overview({ question, modules, files }: { question: string; modules: string[]; files: WorkspaceFile[] }) {
  const t = useT();
  const [answer, setAnswer] = useState<KnowledgeAnswer>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  useEffect(() => () => { active.current = false; }, []);
  async function ask() {
    active.current = true;
    setBusy(true); setAnswer(undefined); setError("");
    try {
      const pages = await Promise.all(modules.map(module => callCapability<KnowledgeSearchPage>("knowledge.search",
        { query: question, ranking: "keyword", module, limit: Math.floor(12 / modules.length) })));
      if (!active.current) return;
      const evidence = pages.flatMap(page => page.passages.map(({ id, revision }) => ({ id, revision })));
      setAnswer(evidence.length ? await callCapability<KnowledgeAnswer>("knowledge.answer", { question, evidence, limit: 12 })
        : { found: false, sources: [] });
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <div className="dr-overview">
    <Button className="dr-text" disabled={busy} onClick={() => void ask()}>
      <Bolt size={20}/>{t(busy ? "workspace.search.answering" : "drive.find.overview")}</Button>
    {error && <p role="alert">{error}</p>}
    {answer && <div className="dr-answer" role="status"><p>{answer.found ? answer.answer : t("workspace.search.noAnswer")}</p>
      {answer.found && <AiReportProblemMenu outputId={`search-answer:${question.trim().slice(0, 120)}`} outputKind="search_result"/>}
      <PassageLinks passages={answer.sources} files={files}/></div>}
  </div>;
}
