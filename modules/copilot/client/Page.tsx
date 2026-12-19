import { lazy, Suspense, useEffect, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useT } from "@open-workspace/client-core/i18n";
import { UnifiedSearch } from "@open-workspace/client-core/knowledge";
import { Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Tabs } from "@open-workspace/client-core/ui/Tabs";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { ArrowLeft, ChevronRight, ListChecks, Menu, MessageSquarePlus, Minimize, Search, Settings, X } from "@open-workspace/client-core/ui/icons";
import { WorkSummary } from "./BackgroundWork";
import { BriefingPanel } from "./BriefingPanel";
import { ConnectionsOverview } from "./ConnectionsOverview";
import { Conversation } from "./Conversation";
import { DeckCreator } from "./DeckCreator";
import { GemsPanel } from "./GemsPanel";
import { History } from "./History";
import { ImageStudio } from "./ImageStudio";
import { PersonalSettingsModal, useStudioSkills } from "./PersonalSettingsModal";
import { ResearchPanel } from "./ResearchPanel";
import { WorkspaceAppsCard } from "./WorkspaceAppsCard";
import { useAgent } from "./agent-store";
import { dockToSide } from "./page-navigation";
import { startOver } from "./store";
import { useWorkStatus } from "./work-store";
import "./copilot.css";

const Notebooks = lazy(() => import("./Notebooks"));
const TaskOverview = lazy(() => import("./AgentPage").then((module) => ({ default: module.TaskOverview })));
const ScheduledActions = lazy(() => import("./ScheduledActions").then((module) => ({ default: module.ScheduledActions })));

const tools = ["chat", "gems", "research", "briefing", "images", "decks", "connectors"] as const;

export default function Page({ app, route, files }: AppPageProps) {
  const t = useT();
  const session = useSession();
  const { agent } = useAgent();
  const title = agent ? t("copilot.askNamed", { name: agent.name }) : t("copilot.pageTitle");
  const [, , section, sub] = route.split("?")[0].split("/");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const studio = useStudioSkills();
  const work = useWorkStatus();
  const taskStatus = work.status;
  const showTasks = session?.principal?.workspace && session.principal.workspace.role !== "guest" && taskStatus?.proactive.on;
  const tasks = section === "tasks" || section === "scheduled";
  const showTools = !tasks && section !== "search" && section !== "notebooks";
  const heading = tasks ? t("copilot.nav.tasks") : section === "search" ? t("copilot.search.title")
    : section === "notebooks" ? t("copilot.notebooks.heading") : title;
  const modes = tools.filter(id => id !== "briefing" || session?.modelsConfigured);
  const mode = modes.find(id => id === section) ?? "chat";
  const settings = section === "agent" || section === "profile" ? section
    : section === "skills" && session?.modelsConfigured && !studio ? "skills" : undefined;

  useEffect(() => {
    if (section === "skills" && studio) location.replace(sub === "new" ? "#/flows/skills/new" : "#/flows/skills");
  }, [section, studio, sub]);

  function navigate(path = "") {
    setMenuOpen(false);
    location.hash = path ? `#/copilot/${path}` : "#/copilot";
  }

  const toolTabs = tasks
    ? [{ value: "tasks", label: t("copilot.nav.overview") }, { value: "scheduled", label: t("copilot.scheduled.title") }]
    : modes.map(id => ({ value: id, label: t(`copilot.bp29.mode.${id}`) }));
  const selected = tasks ? section : mode;
  const toolsLabel = tasks ? heading : t("copilot.bp29.modes.label");
  const selectTool = (id: string) => navigate(id === "chat" ? "" : id);

  const navigation = <>
    <button type="button" className="cp-new" onClick={() => { navigate(); startOver(); }}><MessageSquarePlus size={20} aria-hidden/>{t("copilot.newConversation")}</button>
    <nav className="cp-tabs" aria-label={t("copilot.nav.title")}>
      <button type="button" aria-current={section === "search" ? "page" : undefined} onClick={() => navigate("search")}>
        <Search size={18} aria-hidden/>{t("copilot.search.title")}
      </button>
      {showTasks && <button type="button" aria-current={tasks ? "page" : undefined} onClick={() => navigate("tasks")}>
        <ListChecks size={18} aria-hidden/>{t("copilot.nav.tasks")}
        {taskStatus.waiting > 0 ? <span className="ag-count">{t("copilot.nav.waiting", { count: taskStatus.waiting })}</span>
          : taskStatus.current.length > 0 && <span className="ag-count">{t("copilot.nav.running", { count: taskStatus.current.length })}</span>}
      </button>}
    </nav>
    <h2 className="cp-recent">{t("copilot.nav.history")}</h2>
    <div className="cp-sources-body"><History onOpen={() => navigate()}/></div>
    <button type="button" className="cp-preferences" aria-haspopup="dialog" onClick={() => { setMenuOpen(false); setSettingsOpen(true); }}>
      <Settings size={18} aria-hidden/>{t("copilot.settings.title")}<ChevronRight size={16} aria-hidden/>
    </button>
  </>;

  return <PageSurface
    mode="workspace"
    app={app}
    title={heading}
    className="cp-page"
    sidebar={menuOpen ? undefined : <aside className="cp-sources">{navigation}</aside>}
    chrome={{ bodyClassName: "cp-page-body" }}
    overlays={<>
      {menuOpen && <Modal className="cp-nav-dialog" labelledBy="cp-nav-title" onClose={() => setMenuOpen(false)}>
        <header className="cp-settings-header">
          <h2 id="cp-nav-title">{t("copilot.nav.title")}</h2>
          <button type="button" className="cp-icon" aria-label={t("copilot.close")} onClick={() => setMenuOpen(false)}><X size={20}/></button>
        </header>
        <div className="cp-sources">{navigation}</div>
      </Modal>}
      <PersonalSettingsModal open={settings ?? (settingsOpen ? "agent" : undefined)} createSkill={section === "skills" && sub === "new"}
        onClose={() => { setSettingsOpen(false); if (settings) navigate(); }}/>
    </>}
  >
    <main className="cp-main" aria-label={heading}>
      <div className="cp-page-head">
        <button type="button" className="cp-icon cp-nav-toggle" aria-label={t("copilot.nav.title")} onClick={() => setMenuOpen(true)}><Menu size={20}/></button>
        {!showTools && <button type="button" className="cp-back-chat" aria-label={t("copilot.nav.backToChat")} onClick={() => navigate()}>
          <ArrowLeft size={18} aria-hidden/><span>{t("copilot.nav.backToChat")}</span>
        </button>}
        {(showTools || tasks) && <>
          <Tabs className="cp-bp-modes" aria-label={toolsLabel} value={selected} items={toolTabs} onValueChange={selectTool}/>
          <SelectControl className="cp-tool-picker" aria-label={toolsLabel} value={selected} onChange={event => selectTool(event.target.value)}>
            {toolTabs.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </SelectControl>
        </>}
        {showTools && <WorkspaceAppsCard/>}
        <button type="button" className="cp-dock-button" aria-label={t("copilot.nav.dock")} title={t("copilot.nav.dock")} onClick={dockToSide}>
          <Minimize size={20} aria-hidden/><span>{t("copilot.nav.dock")}</span>
        </button>
      </div>
      {tasks ? <div key={section} className="ag-main">
        {!showTasks && work.status === undefined ? <LoadingBar label={t("copilot.loading")}/> :
          !showTasks ? <p role="status">{work.error || t("copilot.work.proactiveOff")}</p> :
          <Suspense fallback={<LoadingBar/>}>{section === "tasks" ? <TaskOverview work={work} files={files}/> : <ScheduledActions/>}</Suspense>}
      </div> : section === "search" ? <UnifiedSearch files={files}/> : section === "notebooks" ? (
        <Suspense fallback={<LoadingBar/>}><Notebooks initialId={sub ? decodeURIComponent(sub) : undefined}/></Suspense>
      ) : <>
        {mode === "chat" && <>
          <WorkSummary {...work} href="#/copilot/tasks"/>
          <Conversation wide/>
        </>}
        {mode === "gems" && <GemsPanel/>}
        {mode === "research" && <ResearchPanel/>}
        {mode === "briefing" && <BriefingPanel/>}
        {mode === "images" && <ImageStudio/>}
        {mode === "decks" && <DeckCreator/>}
        {mode === "connectors" && <ConnectionsOverview/>}
      </>}
    </main>
  </PageSurface>;
}
