import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import { UnifiedSearch } from "@open-workspace/client-core/knowledge";
import { Plus, SlidersHorizontal } from "@open-workspace/client-core/ui/icons";
import { AgentSettings } from "./Agent";
import { BackgroundWork } from "./BackgroundWork";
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
import "./copilot.css";

const Notebooks = lazy(() => import("./Notebooks"));

type Tab = "history" | "search" | "notebooks" | "profile" | "agent" | "skills";
type MainMode = "chat" | "gems" | "research" | "briefing" | "images" | "decks" | "connectors";

function routeTab(route: string): { tab: Tab; notebookId?: string; newSkill?: boolean } {
  const [, , section, sub] = route.split("/");
  if (section === "skills") return { tab: "skills", newSkill: sub === "new" };
  if (section === "search") return { tab: "search" };
  if (section === "notebooks") return { tab: "notebooks", notebookId: sub ? decodeURIComponent(sub) : undefined };
  return { tab: "history" };
}

/*
 * Copilot's own page, the global entry (COP-01), laid out as Drive's "Ask Gemini" page (docs/ui/copilot.md): a column
 * of the person's conversations on the left and the conversation or BP29 studio tools (Gems, Research, Daily Briefing,
 * Image Studio, Deck Creator, Workspace Connectors) in the main area beside it, alongside unified Search and Research
 * Notebooks (BP35).
 */
export default function Page({ app, route }: AppPageProps) {
  const t = useT();
  const session = useSession();
  const modelsConfigured = Boolean(session?.modelsConfigured);
  const { agent } = useAgent();
  const title = agent ? t("copilot.askNamed", { name: agent.name }) : t("copilot.pageTitle");
  const initial = routeTab(route);
  const [tab, setTab] = useState<Tab>(initial.tab);
  const [mode, setMode] = useState<MainMode>("chat");
  const [settingsTab, setSettingsTab] = useState<PersonalSettingsTab>();
  const pendingTab = useRef<Tab | undefined>(undefined);
  useEffect(() => {
    if (pendingTab.current) {
      const target = pendingTab.current;
      pendingTab.current = undefined;
      setTab(target);
      return;
    }
    setTab(routeTab(route).tab);
  }, [route]);

  function selectTab(next: Tab) {
    setTab(next);
    const targetHash = next === "search" || next === "notebooks" || next === "skills" ? `#/copilot/${next}` : "#/copilot";
    if (window.location.hash !== targetHash) {
      pendingTab.current = next;
      window.location.hash = targetHash;
    }
  }

  useEffect(() => {
    if (session !== undefined && !modelsConfigured) {
      if (mode === "briefing") setMode("chat");
      if (tab === "skills") setTab("history");
    }
  }, [session, modelsConfigured, mode, tab]);

  const wideTool = tab === "search" || tab === "notebooks";
  const modes: { id: MainMode; label: string }[] = [
    { id: "chat", label: "copilot.bp29.mode.chat" },
    { id: "gems", label: "copilot.bp29.mode.gems" },
    { id: "research", label: "copilot.bp29.mode.research" },
    ...(modelsConfigured ? [{ id: "briefing" as const, label: "copilot.bp29.mode.briefing" }] : []),
    { id: "images", label: "copilot.bp29.mode.images" },
    { id: "decks", label: "copilot.bp29.mode.decks" },
    { id: "connectors", label: "copilot.bp29.mode.connectors" },
  ];
  return <div className="cp-page">
    <ProductBar app={app}/>
    <div className="cp-page-body">
      <aside className="cp-sources">
        <button type="button" className="cp-new" onClick={() => { selectTab("history"); setMode("chat"); startOver(); }}><Plus size={20}/>{t("copilot.newConversation")}</button>
        <div className="cp-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "history"} onClick={() => selectTab("history")}>{t("copilot.conversations")}</button>
          <button type="button" role="tab" aria-selected={tab === "search"} onClick={() => selectTab("search")}>{t("copilot.search.title")}</button>
          <button type="button" role="tab" aria-selected={tab === "notebooks"} onClick={() => selectTab("notebooks")}>{t("copilot.notebooks.title")}</button>
          <button type="button" role="tab" aria-selected={tab === "profile"} onClick={() => selectTab("profile")}>{t("copilot.profile.title")}</button>
          <button type="button" role="tab" aria-selected={tab === "agent"} onClick={() => selectTab("agent")}>{t("copilot.agent.title")}</button>
          {modelsConfigured && <button type="button" role="tab" aria-selected={tab === "skills"} onClick={() => selectTab("skills")}>{t("copilot.skills.title")}</button>}
        </div>
        {!wideTool && (
          <div className="cp-sources-body" role="tabpanel">
            {tab === "history" ? <History/> : tab === "profile" ? <Profile/> : tab === "skills" ? <Skills key={route} create={initial.newSkill}/> : <AgentSettings/>}
          </div>
        )}
      </aside>
      <main className="cp-main" aria-label={tab === "search" ? t("copilot.search.title") : tab === "notebooks" ? t("copilot.notebooks.heading") : title}>
        {tab === "search" ? <UnifiedSearch/> : tab === "notebooks" ? (
          <Suspense fallback={null}><Notebooks initialId={initial.notebookId}/></Suspense>
        ) : <>
          <div className="cp-page-head">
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
            <BackgroundWork/>
            <Conversation wide onAgent={() => selectTab("agent")}/>
          </>}
          {mode === "gems" && <GemsPanel/>}
          {mode === "research" && <ResearchPanel/>}
          {mode === "briefing" && modelsConfigured && <BriefingPanel/>}
          {mode === "images" && <ImageStudio/>}
          {mode === "decks" && <DeckCreator/>}
          {mode === "connectors" && <ConnectionsOverview/>}
        </>}
      </main>
    </div>
    <PersonalSettingsModal open={settingsTab} onClose={() => setSettingsTab(undefined)}/>
  </div>;
}
