import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useT } from "@open-workspace/client-core/i18n";
import { UnifiedSearch } from "@open-workspace/client-core/knowledge";
import { Modal } from "@open-workspace/client-core/shell";
import { BookOpen, Clock3, FileText, History as HistoryIcon, ListChecks, Menu, MessageSquarePlus, Search, Settings, SlidersHorizontal, X } from "@open-workspace/client-core/ui/icons";
import { AgentSettings } from "./Agent";
import { WorkSummary } from "./BackgroundWork";
import { BriefingPanel } from "./BriefingPanel";
import { ConnectionsOverview } from "./ConnectionsOverview";
import { Conversation } from "./Conversation";
import { DeckCreator } from "./DeckCreator";
import { GemsPanel } from "./GemsPanel";
import { History } from "./History";
import { ImageStudio } from "./ImageStudio";
import { PersonalSettingsModal, type PersonalSettingsTab } from "./PersonalSettingsModal";
import { Profile } from "./Profile";
import { ResearchPanel } from "./ResearchPanel";
import { Skills } from "./Skills";
import { WorkspaceAppsCard } from "./WorkspaceAppsCard";
import { useAgent } from "./agent-store";
import { startOver } from "./store";
import { useWorkStatus } from "./work-store";
import "./copilot.css";

const Notebooks = lazy(() => import("./Notebooks"));

const TaskOverview = lazy(() => import("./AgentPage").then((module) => ({ default: module.TaskOverview })));
const ScheduledActions = lazy(() => import("./ScheduledActions").then((module) => ({ default: module.ScheduledActions })));

type Tab = "tasks" | "scheduled" | "history" | "search" | "notebooks" | "profile" | "agent" | "skills";
type MainMode = "chat" | "gems" | "research" | "briefing" | "images" | "decks" | "connectors";

function routeTab(route: string): { tab: Tab; notebookId?: string; newSkill?: boolean } {
  const [, , section, sub] = route.split("/");
  if (section === "skills") return { tab: "skills", newSkill: sub === "new" };
  if (section === "search" || section === "tasks" || section === "scheduled" || section === "agent" || section === "profile") return { tab: section };
  if (section === "notebooks") return { tab: "notebooks", notebookId: sub ? decodeURIComponent(sub) : undefined };
  return { tab: "history" };
}

/*
 * Copilot's own page, the global entry (COP-01), laid out as Drive's "Ask Gemini" page (docs/ui/copilot.md): a column
 * of the person's conversations on the left and the conversation or BP29 studio tools (Gems, Research, Daily Briefing,
 * Image Studio, Deck Creator, Workspace Connectors) in the main area beside it, alongside unified Search and Research
 * Notebooks (BP35).
 */
export default function Page({ app, route, files }: AppPageProps) {
  const t = useT();
  const session = useSession();
  const modelsConfigured = Boolean(session?.modelsConfigured);
  const { agent } = useAgent();
  const title = agent ? t("copilot.askNamed", { name: agent.name }) : t("copilot.pageTitle");
  const initial = routeTab(route);
  const tab = initial.tab === "skills" && !modelsConfigured ? "history" : initial.tab;
  const [mode, setMode] = useState<MainMode>("chat");
  const [settingsTab, setSettingsTab] = useState<PersonalSettingsTab>();
  const [menuOpen, setMenuOpen] = useState(false);
  const work = useWorkStatus();
  const showTasks = session?.principal?.workspace && session.principal.workspace.role !== "guest" && work.status?.proactive.on;

  function selectTab(next: Tab) {
    if (next === "search" || next === "notebooks" || next === "tasks" || next === "scheduled") setMenuOpen(false);
    window.location.hash = next === "history" ? "#/copilot" : `#/copilot/${next}`;
  }

  useEffect(() => {
    if (session !== undefined && !modelsConfigured && mode === "briefing") setMode("chat");
  }, [session, modelsConfigured, mode]);

  useEffect(() => {
    if (tab === "agent" || tab === "skills" || tab === "profile") {
      if (window.matchMedia("(max-width: 899px)").matches) setMenuOpen(true);
    }
  }, [tab]);

  const taskTab = tab === "tasks" || tab === "scheduled";
  const wideTool = tab === "search" || tab === "notebooks" || taskTab;
  const modes: { id: MainMode; label: string }[] = [
    { id: "chat", label: "copilot.bp29.mode.chat" },
    { id: "gems", label: "copilot.bp29.mode.gems" },
    { id: "research", label: "copilot.bp29.mode.research" },
    ...(modelsConfigured ? [{ id: "briefing" as const, label: "copilot.bp29.mode.briefing" }] : []),
    { id: "images", label: "copilot.bp29.mode.images" },
    { id: "decks", label: "copilot.bp29.mode.decks" },
    { id: "connectors", label: "copilot.bp29.mode.connectors" },
  ];
  const tabs: { id: Tab; label: string; Icon: ComponentType<{ size: number }> }[] = [
    { id: "history", label: "copilot.nav.history", Icon: HistoryIcon },
    { id: "search", label: "copilot.search.title", Icon: Search },
    { id: "notebooks", label: "copilot.notebooks.title", Icon: BookOpen },
  ];
  if (showTasks) tabs.push(
    { id: "tasks", label: "copilot.work.title", Icon: ListChecks },
    { id: "scheduled", label: "copilot.scheduled.title", Icon: Clock3 },
  );
  if (modelsConfigured) tabs.push({ id: "skills", label: "copilot.skills.title", Icon: AgentEntryMark });
  tabs.push(
    { id: "agent", label: "copilot.nav.personalize", Icon: Settings },
    { id: "profile", label: "copilot.settings.tab.profile", Icon: FileText },
  );
  const active = tabs.find((entry) => entry.id === tab);
  const heading = tab === "notebooks" ? t("copilot.notebooks.heading") : wideTool && active ? t(active.label) : title;
  const menuButton = <button type="button" className="cp-icon cp-nav-toggle" aria-label={t("copilot.nav.title")} onClick={() => setMenuOpen(true)}><Menu size={20}/></button>;
  function showChat() {
    selectTab("history");
    setMode("chat");
    setMenuOpen(false);
  }
  const navigation = <>
    <button type="button" className="cp-new" onClick={() => { showChat(); startOver(); }}><MessageSquarePlus size={20}/>{t("copilot.newConversation")}</button>
    <div className="cp-tabs" role="tablist" aria-orientation="vertical" aria-label={t("copilot.nav.title")}>
      {tabs.map(({ id, label, Icon }) => <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => selectTab(id)}>
        <Icon size={18} aria-hidden/>{t(label)}
      </button>)}
    </div>
    {!wideTool && <div className="cp-sources-body" role="tabpanel">
      {tab === "history" ? <History onOpen={showChat}/> : tab === "profile" ? <Profile/> : tab === "skills" ? <Skills key={route} create={initial.newSkill}/> : <AgentSettings/>}
    </div>}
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
      <PersonalSettingsModal open={settingsTab} onClose={() => setSettingsTab(undefined)}/>
    </>}
  >
    <main className="cp-main" aria-label={heading}>
        {wideTool && <div className="cp-mobile-head">{menuButton}<span className="cp-page-title">{tab === "tasks" ? heading : title}</span></div>}
        {taskTab ? <div className="ag-main">
          {!showTasks ? <p role="status">{work.status === undefined ? t("copilot.loading") : work.error || t("copilot.work.proactiveOff")}</p> :
            <Suspense fallback={null}>{tab === "tasks" ? <TaskOverview work={work}/> : <ScheduledActions/>}</Suspense>}
        </div> : tab === "search" ? <UnifiedSearch files={files}/> : tab === "notebooks" ? (
          <Suspense fallback={null}><Notebooks initialId={initial.notebookId}/></Suspense>
        ) : <>
          <div className="cp-page-head">
            {menuButton}
            <h1 className="cp-page-title">{title}</h1>
            <button
              type="button"
              className="cp-icon"
              aria-label={t("copilot.settings.title")}
              title={t("copilot.settings.title")}
              onClick={() => setSettingsTab("agent")}
            >
              <SlidersHorizontal size={20} aria-hidden/>
            </button>
          </div>
          <WorkspaceAppsCard/>
          <div className="cp-bp-modes" role="tablist" aria-label={t("copilot.bp29.modes.label")}>
            {modes.map((entry) => <button key={entry.id} type="button" role="tab" aria-selected={mode === entry.id} className="cp-bp-mode-tab" onClick={() => setMode(entry.id)}>
              {t(entry.label)}
            </button>)}
          </div>
          {mode === "chat" && <>
            <WorkSummary {...work}/>
            <Conversation wide onAgent={() => setSettingsTab("agent")}/>
          </>}
          {mode === "gems" && <GemsPanel/>}
          {mode === "research" && <ResearchPanel/>}
          {mode === "briefing" && modelsConfigured && <BriefingPanel/>}
          {mode === "images" && <ImageStudio/>}
          {mode === "decks" && <DeckCreator/>}
          {mode === "connectors" && <ConnectionsOverview/>}
        </>}
      </main>
  </PageSurface>;
}
