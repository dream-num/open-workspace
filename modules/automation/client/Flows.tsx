import { useMemo, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff, type AppPageProps } from "@open-workspace/client-core/apps";
import { Popover } from "@open-workspace/client-core/shell";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useT } from "@open-workspace/client-core/i18n";
import { currentPack } from "@open-workspace/client-core/interface";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { BookOpen, CircleCheckBig, Compass, Globe, Plus, Workflow } from "@open-workspace/client-core/ui/icons";
import { api, useLoaded } from "./api";
import { FlowEditor } from "./Editor";
import { ExternalReferenceView } from "./ExternalReferenceView";
import { Activity, Discover, MyFlows, useCreateFlow } from "./Home";
import { RunPage } from "./Run";
import { ReportDeliveryPage } from "./ShareReport";
import { TraceTimelinePanel } from "./TraceTimelinePanel";
import "./flows.css";

/*
 * The Flows app at its own address (FLW-001), after Workspace Studio: a column with Discover, My flows and Activity,
 * the page of the one chosen, and a flow's editor or a run on a page of their own. `#/flows` is Discover,
 * `#/flows/mine` and `#/flows/activity` the others, `#/flows/f/<id>` a flow and `#/flows/r/<id>` a run.
 */
export default function Flows({ app, route }: AppPageProps) {
  const t = useT();
  const session = useSession();
  const me = session?.principal?.user.id;
  const available = (id: string) => {
    const app = appById(id);
    return app && !turnedOff(app, session?.servicesOff);
  };
  const [problem, setProblem] = useState("");
  const { creating, create } = useCreateFlow(setProblem);
  const [rawPath, rawQuery = ""] = route.split("?", 2);
  const [, , place = "", id = "", digest = ""] = rawPath.split("/");
  if (place === "external-ref") {
    return <PageSurface mode="workspace" app={app} className="ph fl-shell"><main className="fl-main"><ExternalReferenceView route={route}/></main></PageSurface>;
  }
  if (place === "report" && /^[\w.~-]+$/.test(id) && /^[a-f0-9]{64}$/.test(digest)) return <PageSurface mode="workspace" app={app} className="ph fl-shell">
    <ReportDeliveryPage key={id + digest} report={{ file: id, digest }}/></PageSurface>;
  if (place === "r" && id) return <PageSurface mode="workspace" app={app} className="ph fl-shell"><RunOf key={id} id={id} me={me}/></PageSurface>;
  const page = place === "mine" ? "mine" : place === "activity" ? "activity" : place === "traces" ? "traces" : "discover";
  const editor = place === "f" && Boolean(id);
  const library = page === "mine" || page === "activity";
  const hasSkills = available("copilot") && session?.modelsConfigured;
  const links = [
    { href: "#/flows", label: "flows.nav.discover", Icon: Compass, current: !editor && page === "discover" },
    { href: "#/flows/mine", label: "flows.nav.mine", Icon: Workflow, current: editor || library },
    ...(hasSkills ? [{ href: "#/copilot/skills", label: "flows.nav.skills", Icon: BookOpen, current: false }] : []),
    ...(available("approvals") ? [{ href: "#/approvals", label: "flows.nav.approvals", Icon: CircleCheckBig, current: false }] : []),
    { href: "#/flows/traces", label: "flows.nav.traces", Icon: Globe, current: !editor && page === "traces" },
  ];
  const traceParams = new URLSearchParams(rawQuery);
  const initialTraceId = place === "traces" ? (id || traceParams.get("trace") || undefined) : undefined;
  const initialCorrelationId = place === "traces" ? (traceParams.get("correlation") || undefined) : undefined;
  const headerAction = currentPack()?.capabilities?.sidebarActionStyle === "header";
  const createMenuItems = (
    <>
      <button type="button" disabled={creating} onClick={create}><Workflow size={18}/>{t("flows.nav.create")}</button>
      <a href="#/copilot/skills/new"><BookOpen size={18}/>{t("flows.nav.newSkill")}</a>
    </>
  );
  const sidebarAction = headerAction ? (
    hasSkills
      ? <Popover label={t("flows.nav.new")} icon={<Plus size={18}/>} align="start">{createMenuItems}</Popover>
      : <IconButton icon={Plus} size="sm" label={t("flows.nav.create")} disabled={creating} onClick={create}/>
  ) : undefined;
  const sidebar = (
    <nav className={`fl-nav ${editor ? "fl-editor-rail" : ""}`} aria-label={t("flows.nav.label")}>
      {!headerAction && (hasSkills ? <Popover className="fl-create-menu" label={t("flows.nav.new")} icon={<Plus size={24}/>} align="start">
        {createMenuItems}
      </Popover> : <button type="button" className="fl-create" aria-label={t("flows.nav.create")} title={t("flows.nav.create")} disabled={creating} onClick={create}>
        <Plus size={24}/><span>{t("flows.nav.create")}</span></button>)}
      {links.map(({ href, label, Icon, current }) => <a key={href} href={href} aria-label={t(label)} title={t(label)} aria-current={current ? "page" : undefined}>
        <Icon size={20} filled={current}/><span>{t(label)}</span>
      </a>)}
    </nav>
  );
  return <PageSurface mode="workspace" app={app} className="ph fl-shell" sidebar={sidebar} sidebarAction={sidebarAction} chrome={{ bodyClassName: "fl-body" }}>
    {editor ? <div className="fl-editor-page">{problem && <p role="alert" className="fl-error">{problem}</p>}
      <FlowEditor key={id} id={id} back="#/flows/mine" me={me}/></div> :
    <main className={`fl-main ${library ? "fl-library" : ""}`}>
      {library && <nav className="fl-library-tabs" aria-label={t("flows.nav.mine")}>
        <a href="#/flows/mine" aria-current={page === "mine" ? "page" : undefined}>{t("flows.nav.mine")}</a>
        <a href="#/flows/activity" aria-current={page === "activity" ? "page" : undefined}>{t("flows.nav.activity")}</a>
      </nav>}
      {problem && <p role="alert" className="fl-error">{problem}</p>}
      {page === "discover" ? <Discover/> : page === "mine" ? <MyFlows me={me}/> : page === "traces" ? <TraceTimelinePanel initialTraceId={initialTraceId} initialCorrelationId={initialCorrelationId}/> : <Activity/>}
    </main>}
  </PageSurface>;
}

function RunOf({ id, me }: { id: string; me?: string }) {
  const loaded = useLoaded(() => Promise.all([api.functions(), api.starters()]), []);
  const functions = useMemo(() => new Map((loaded.value?.[0] ?? []).map((fn) => [fn.name, fn])), [loaded.value]);
  return <RunPage id={id} functions={functions} starters={loaded.value?.[1] ?? []} me={me}/>;
}
