import { useState } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import { Plus } from "@open-workspace/client-core/ui/icons";
import { AgentSettings } from "./Agent";
import { BackgroundWork } from "./BackgroundWork";
import { BriefingPanel } from "./BriefingPanel";
import { ConnectorsPanel } from "./ConnectorsPanel";
import { Conversation } from "./Conversation";
import { DeckCreator } from "./DeckCreator";
import { GemsPanel } from "./GemsPanel";
import { History } from "./History";
import { ImageStudio } from "./ImageStudio";
import { Profile } from "./Profile";
import { ResearchPanel } from "./ResearchPanel";
import { Skills } from "./Skills";
import { WorkspaceAppsCard } from "./WorkspaceAppsCard";
import { useAgent } from "./agent-store";
import { startOver } from "./store";
import "./copilot.css";

type MainMode = "chat" | "gems" | "research" | "briefing" | "images" | "decks" | "connectors";

/*
 * Copilot's own page, the global entry (COP-01), laid out as Drive's "Ask Gemini" page (docs/ui/copilot.md): a column
 * of the person's conversations on the left and the conversation or BP29 studio tools (Gems, Research, Daily Briefing,
 * Image Studio, Deck Creator, Workspace Connectors) in the main area beside it.
 */
export default function Page({ app }: AppPageProps) {
  const t = useT();
  const { agent } = useAgent();
  const title = agent ? t("copilot.askNamed", { name: agent.name }) : t("copilot.pageTitle");
  const [tab, setTab] = useState<"history" | "profile" | "agent" | "skills">("history");
  const [mode, setMode] = useState<MainMode>("chat");
  const modes: { id: MainMode; label: string }[] = [
    { id: "chat", label: "copilot.bp29.mode.chat" },
    { id: "gems", label: "copilot.bp29.mode.gems" },
    { id: "research", label: "copilot.bp29.mode.research" },
    { id: "briefing", label: "copilot.bp29.mode.briefing" },
    { id: "images", label: "copilot.bp29.mode.images" },
    { id: "decks", label: "copilot.bp29.mode.decks" },
    { id: "connectors", label: "copilot.bp29.mode.connectors" },
  ];
  return <div className="cp-page">
    <ProductBar app={app}/>
    <div className="cp-page-body">
      <aside className="cp-sources">
        <button type="button" className="cp-new" onClick={() => { setMode("chat"); startOver(); }}><Plus size={20}/>{t("copilot.newConversation")}</button>
        <div className="cp-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "history"} onClick={() => setTab("history")}>{t("copilot.conversations")}</button>
          <button type="button" role="tab" aria-selected={tab === "profile"} onClick={() => setTab("profile")}>{t("copilot.profile.title")}</button>
          <button type="button" role="tab" aria-selected={tab === "agent"} onClick={() => setTab("agent")}>{t("copilot.agent.title")}</button>
          <button type="button" role="tab" aria-selected={tab === "skills"} onClick={() => setTab("skills")}>{t("copilot.skills.title")}</button>
        </div>
        <div className="cp-sources-body" role="tabpanel">{tab === "history" ? <History/> : tab === "profile" ? <Profile/> : tab === "skills" ? <Skills/> : <AgentSettings/>}</div>
      </aside>
      <main className="cp-main" aria-label={title}>
        <h1 className="cp-page-title">{title}</h1>
        <WorkspaceAppsCard/>
        <div className="cp-bp-modes" role="tablist" aria-label={t("copilot.bp29.modes.label")}>
          {modes.map((entry) => <button key={entry.id} type="button" role="tab" aria-selected={mode === entry.id} className="cp-bp-mode-tab" onClick={() => setMode(entry.id)}>
            {t(entry.label)}
          </button>)}
        </div>
        {mode === "chat" && <>
          <BackgroundWork/>
          <Conversation wide onAgent={() => setTab("agent")}/>
        </>}
        {mode === "gems" && <GemsPanel/>}
        {mode === "research" && <ResearchPanel/>}
        {mode === "briefing" && <BriefingPanel/>}
        {mode === "images" && <ImageStudio/>}
        {mode === "decks" && <DeckCreator/>}
        {mode === "connectors" && <ConnectorsPanel/>}
      </main>
    </div>
  </div>;
}
