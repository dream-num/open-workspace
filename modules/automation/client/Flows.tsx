import { Suspense, useMemo, useState } from "react";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff, type AppPageProps } from "@open-workspace/client-core/apps";
import { Modal, Popover } from "@open-workspace/client-core/shell";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useT } from "@open-workspace/client-core/i18n";
import { currentPack, useSidebarHeaderAction } from "@open-workspace/client-core/interface";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { BookOpen, CircleCheckBig, Compass, ConversionPath, LayoutGrid, Link, Menu, Plus } from "@open-workspace/client-core/ui/icons";
import { api, useLoaded } from "./api";
import { StudioConnections } from "./Connections";
import { CapabilityLibrary } from "./CapabilityLibrary";
import { FlowEditor } from "./Editor";
import { ExternalReferenceView } from "./ExternalReferenceView";
import { Activity, Discover, MyFlows, useCreateFlow } from "./Home";
import { RunPage } from "./Run";
import { ReportDeliveryPage } from "./ShareReport";
import { TraceTimelinePanel } from "./TraceTimelinePanel";
import "./flows.css";

/** Studio keeps one navigation rail across the flow library, skills, approvals and connections (FLW-001). */
export default function Flows({ app, route }: AppPageProps) {
  const t = useT();
  const headerAction = useSidebarHeaderAction();
  const docked = currentPack()?.capabilities?.sidebarActionStyle === "header";
  const session = useSession();
  const me = session?.principal?.user.id;
  const [collapsed, setCollapsed] = useState(false);
  const embedded = (appId: string, name: string) => {
    const owner = appById(appId);
    if (!owner || owner.state === "planned" || turnedOff(owner, session?.servicesOff)) return;
    return owner.embeddedPages?.[name];
  };
  const Skills = session?.modelsConfigured ? embedded("copilot", "skills") : undefined;
  const Approvals = embedded("approvals", "inbox");
  const [problem, setProblem] = useState("");
  const { creating, create } = useCreateFlow(setProblem);
  const [rawPath, rawQuery = ""] = route.split("?", 2);
  const [confirmNew, setConfirmNew] = useState(() => new URLSearchParams(rawQuery).get("create") === "flow");
  const closeNew = () => {
    setConfirmNew(false);
    window.history.replaceState(null, "", "#" + rawPath);
  };
  const [, , place = "", id = "", digest = ""] = rawPath.split("/");
  if (place === "external-ref") {
    return <PageSurface mode="workspace" app={app} className="ph fl-shell"><main className="fl-main"><ExternalReferenceView route={route}/></main></PageSurface>;
  }
  if (place === "report" && /^[\w.~-]+$/.test(id) && /^[a-f0-9]{64}$/.test(digest)) return <PageSurface mode="workspace" app={app} className="ph fl-shell">
    <ReportDeliveryPage key={id + digest} report={{ file: id, digest }}/></PageSurface>;
  if (place === "r" && id) return <PageSurface mode="workspace" app={app} className="ph fl-shell"><RunOf key={id} id={id} me={me}/></PageSurface>;
  const editor = place === "f" && Boolean(id);
  const library = place === "mine" || place === "activity" || place === "traces";
  const contributed = place === "connections" || place === "skills" || place === "approvals";
  const Content = place === "skills" ? Skills : Approvals;
  const links = [
    { href: "#/flows", label: "flows.nav.discover", Icon: Compass, current: !editor && !library && !contributed && place !== "catalog" },
    { href: "#/flows/mine", label: "flows.nav.label", Icon: ConversionPath, current: editor || library },
    { href: "#/flows/catalog", label: "flows.catalog.title", Icon: LayoutGrid, current: place === "catalog" },
    ...(Skills ? [{ href: "#/flows/skills", label: "flows.nav.skills", Icon: BookOpen, current: place === "skills" }] : []),
    ...(Approvals ? [{ href: "#/flows/approvals", label: "flows.nav.approvals", Icon: CircleCheckBig, current: place === "approvals" }] : []),
    { href: "#/flows/connections", label: "flows.connectors.title", Icon: Link, current: place === "connections" },
  ];
  const traceParams = new URLSearchParams(rawQuery);
  const initialTraceId = place === "traces" ? (id || traceParams.get("trace") || undefined) : undefined;
  const initialCorrelationId = place === "traces" ? (traceParams.get("correlation") || undefined) : undefined;
  const createMenuItems = (
    <>
      <a href="#/flows/skills/new" aria-label={t("flows.nav.newSkill")}><BookOpen size={18}/><span>{t("flows.nav.newSkill")}<small>{t("flows.nav.skillHint")}</small></span></a>
      <button type="button" aria-label={t("flows.nav.create")} disabled={creating} onClick={create}><ConversionPath size={18}/><span>{t("flows.nav.create")}<small>{t("flows.nav.flowHint")}</small></span></button>
    </>
  );
  const sidebarAction = headerAction ? (
    Skills
      ? <Popover className="fl-header-menu" label={t("flows.nav.new")} icon={<Plus size={18}/>} align="start">{createMenuItems}</Popover>
      : <IconButton icon={Plus} size="sm" label={t("flows.nav.create")} disabled={creating} onClick={create}/>
  ) : undefined;
  const rail = headerAction ? "fl-docked" : editor ? "fl-collapsed fl-editor-rail" : collapsed ? "fl-collapsed" : "";
  const sidebar = (
    <nav className={`fl-nav ${rail}`} aria-label={t("flows.nav.studio")}>
      {!headerAction && (Skills ? <Popover className="fl-create-menu" label={t("flows.nav.new")} icon={<Plus size={24}/>} align="start">
        {createMenuItems}
      </Popover> : <button type="button" className="fl-create" aria-label={t("flows.nav.create")} title={t("flows.nav.create")} disabled={creating} onClick={create}>
        <Plus size={24}/><span>{t("flows.nav.create")}</span></button>)}
      {links.map(({ href, label, Icon, current }) => <a key={href} href={href} aria-label={t(label)} title={t(label)} aria-current={current ? "page" : undefined}>
        <Icon size={20} filled={current}/><span>{t(label)}</span>
      </a>)}
    </nav>
  );
  const toggle = !docked && !editor && <IconButton className="fl-nav-toggle" icon={Menu}
    label={t(collapsed ? "flows.nav.expand" : "flows.nav.collapse")} aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}/>;
  return <PageSurface mode="workspace" app={app} className={docked ? "ph fl-shell fl-inset" : "ph fl-shell"} sidebar={sidebar} sidebarAction={sidebarAction}
    barNavigation={toggle} chrome={{ bodyClassName: "fl-body" }}>
    {confirmNew && <Modal className="fl-io-modal" labelledBy="fl-create-title" onClose={closeNew}>
      <h2 id="fl-create-title">{t("flows.nav.create")}</h2>
      <p className="fl-panel-lead">{t("flows.nav.flowHint")}</p>
      <div className="fl-actions">
        <button type="button" className="fl-button" onClick={closeNew}>{t("flows.add.close")}</button>
        <button type="button" className="fl-button primary" disabled={creating} onClick={() => { closeNew(); void create(); }}>{t("flows.nav.create")}</button>
      </div>
    </Modal>}
    {editor ? <div className="fl-editor-page">{problem && <p role="alert" className="fl-error">{problem}</p>}
      <FlowEditor key={id} id={id} back="#/flows/mine" me={me}/></div> :
    <div key={library ? "library" : place} className={`fl-main ${library || contributed || place === "catalog" ? "fl-library" : ""} ${place === "skills" ? "fl-skills" : ""}`}>
      {problem && <p role="alert" className="fl-error">{problem}</p>}
      {place === "catalog" ? <CapabilityLibrary key={sessionScope(session)}/> : place === "connections" ? <StudioConnections tab={id}/> : contributed ? <Suspense fallback={<LoadingBar label={t("flows.loading")}/>}>
        {Content ? <Content base={`/flows/${place}`} route={route}/> : <p role="status">{t("flows.nav.unavailable")}</p>}
      </Suspense> : library ? <main>
        <h1>{t("flows.nav.label")}</h1>
        <nav className="fl-library-tabs" aria-label={t("flows.nav.label")}>
          <a href="#/flows/mine" aria-current={place === "mine" ? "page" : undefined}>{t("flows.nav.label")}</a>
          <a href="#/flows/activity" aria-current={place === "activity" ? "page" : undefined}>{t("flows.nav.activity")}</a>
          <a href="#/flows/traces" aria-current={place === "traces" ? "page" : undefined}>{t("flows.nav.traces")}</a>
        </nav>
        {place === "mine" ? <MyFlows me={me}/> : place === "traces" ?
          <TraceTimelinePanel initialTraceId={initialTraceId} initialCorrelationId={initialCorrelationId}/> : <Activity/>}
      </main> : <main><Discover approvals={Boolean(Approvals)}/></main>}
    </div>}
  </PageSurface>;
}

function RunOf({ id, me }: { id: string; me?: string }) {
  const loaded = useLoaded(() => Promise.all([api.functions(), api.starters()]), []);
  const functions = useMemo(() => new Map((loaded.value?.[0] ?? []).map((fn) => [fn.name, fn])), [loaded.value]);
  return <RunPage id={id} functions={functions} starters={loaded.value?.[1] ?? []} me={me}/>;
}
