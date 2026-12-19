import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useMemo, useRef, useState } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { formatWhen } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { CircleCheck, MessagesSquare, TriangleAlert } from "@open-workspace/client-core/ui/icons";
import { PROJECT_CAPABILITIES, type ProjectDigest, type ProjectRecord, type ProjectSignal } from "@open-workspace/core/projects";
import { ProjectQuestions } from "./ProjectGraph";
import "./project-brief.css";

const sections = [
  { kind: "progress", Icon: CircleCheck, empty: "projects.brief.noneProgress" },
  { kind: "difference", Icon: MessagesSquare, empty: "projects.brief.noneDifference" },
  { kind: "risk", Icon: TriangleAlert, empty: "projects.brief.noneRisk" },
] as const;

export function ProjectBrief({ goal, facts, pending }: { goal: ProjectRecord; facts?: ProjectSignal[]; pending?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const configured = useModelsConfigured();
  const rooms = useMemo(() => new Set(goal.bindings.filter(b => b.resource.type === "chat.conversation").map(b => b.resource.id)), [goal]);
  const excerpts = useMemo(() => new Set(goal.bindings.flatMap(b => {
    const anchor = b.communication?.anchor;
    return anchor?.kind === "message" ? [anchor.conversation] : [];
  })), [goal]);
  const linked = rooms.size > 0 || goal.bindings.some(b => b.communication);
  const [data, setData] = useState<{ goal: ProjectRecord; digest: ProjectDigest }>();
  const [expanded, setExpanded] = useState(false);
  const [revision, refresh] = useState(0);
  const [active, setActive] = useState(!document.hidden);
  const lastModel = useRef(0);
  const pendingMessages = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    window.clearTimeout(pendingMessages.current);
    pendingMessages.current = undefined;
  }, [goal.id]);
  const digest = data?.goal === goal ? data.digest : undefined;
  const invalidate = () => { setData(undefined); refresh(value => value + 1); };
  useLiveEvents(linked ? ["chat.*", "authorization.access.changed", "office.comment.*", "mail.message.*"] : [], event => {
    const id = (event.data as { conversation?: string })?.conversation;
    if (event.type.startsWith("chat.") && id && !rooms.has(id) && !excerpts.has(id)) return;
    if (event.type.startsWith("chat.") && event.type.endsWith(".message.created")) {
      if (!id || !rooms.has(id) || pendingMessages.current !== undefined) return;
      // Keep the current digest in view while new posts arrive. Access changes
      // and deletions still clear it immediately, including during a burst.
      pendingMessages.current = window.setTimeout(() => {
        pendingMessages.current = undefined;
        refresh(value => value + 1);
      }, 900);
      return;
    }
    if ((event.type.startsWith("office.") || event.type.startsWith("mail.")) && !goal.bindings.some(b => b.communication)) return;
    invalidate();
  }, reason => { if (reason !== "subscribed") invalidate(); });
  useEffect(() => {
    function visibility() {
      setActive(!document.hidden);
      if (document.hidden) { setData(undefined); lastModel.current = 0; }
    }
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  useEffect(() => {
    if (!linked || !active) return;
    const controller = new AbortController();
    const { signal } = controller;
    const read = async (summarize: boolean) => {
      const result = await callCapability<ProjectDigest>(PROJECT_CAPABILITIES.digest, {
        projectId: goal.id, summarize,
      }, { signal }).catch(() => undefined);
      if (!signal.aborted && (result || !summarize))
        setData({ goal, digest: result ?? { signals: [], partial: true } });
    };
    // Batch bursts of live edits. Plain excerpts are ready first. Never start a
    // background conversation or send a notification just because a message arrived.
    let retry: number | undefined;
    const timer = window.setTimeout(async () => {
      await read(false);
      if (signal.aborted || !configured || !rooms.size) return;
      const summarize = () => {
        lastModel.current = Date.now();
        void read(true);
      };
      const remaining = lastModel.current + 300_000 - Date.now();
      if (remaining > 0) retry = window.setTimeout(summarize, remaining);
      else summarize();
    }, 0);
    return () => { controller.abort(); window.clearTimeout(timer); window.clearTimeout(retry); };
  }, [goal, revision, linked, active, configured, rooms, locale]);

  const signals = [...(digest?.signals ?? []), ...(facts ?? [])];
  if (!facts && !linked) return null;
  const loading = pending || (linked && !digest);
  const partial = digest?.partial;
  return <section className="pb" aria-label={t(facts ? "projects.brief.title" : "projects.brief.discussion")}>
    <header>
      <h2><AgentEntryMark size={22}/>{t(facts ? "projects.brief.title" : "projects.brief.discussion")}</h2>
      <span>{t("projects.brief.private")} · {partial ? t("projects.brief.partial") : t("projects.brief.access")}</span>
      <ProjectQuestions goal={goal}/>
    </header>
    <div className="pb-grid">
      {sections.map(({ kind, Icon, empty }) => {
        const list = signals.filter(item => item.kind === kind);
        return <div key={kind} className="pb-section" data-kind={kind}>
          <h3><Icon size={17}/>{t(`projects.brief.${kind}`)} {!!list.length && <span>{list.length}</span>}</h3>
          {!list.length && (loading ? <LoadingBar label={t("projects.summary.loading")}/> : <p>{t(partial ? "projects.brief.partial" : empty)}</p>)}
          {list.slice(0, expanded ? list.length : 2).map((item, index) => <div key={item.href + index}>
            <a href={item.href} title={item.text}><div dir="auto">{item.summary || item.text}</div></a>
            <small>{item.summary && <>{t("projects.brief.ai")} · </>}
              {item.author && <><PersonChip id={item.authorId} name={item.author} picture={item.authorPicture} size={20}/> · </>}
              {formatWhen(item.at, locale)}</small>
          </div>)}
        </div>;
      })}
    </div>
    {sections.some(s => signals.filter(item => item.kind === s.kind).length > 2) &&
      <button type="button" className="pb-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? t("projects.brief.less") : t("projects.brief.more", { count: sections.reduce((n, s) =>
          n + Math.max(0, signals.filter(item => item.kind === s.kind).length - 2), 0) })}</button>}
  </section>;
}
