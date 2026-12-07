import { useEffect, useState } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import type { SidePanelProps } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { ArrowLeft, History as HistoryIcon, Plus, SlidersHorizontal, X } from "@open-workspace/client-core/ui/icons";
import { AgentSettings } from "./Agent";
import { AgentMark } from "./AgentIntro";
import { useAgent } from "./agent-store";
import { BackgroundWork } from "./BackgroundWork";
import { BriefingPanel } from "./BriefingPanel";
import { ConnectionsOverview } from "./ConnectionsOverview";
import { Conversation } from "./Conversation";
import { DeckCreator } from "./DeckCreator";
import { GemsPanel } from "./GemsPanel";
import { History } from "./History";
import { ImageStudio } from "./ImageStudio";
import { Profile } from "./Profile";
import { ResearchPanel } from "./ResearchPanel";
import { startOver } from "./store";
import "./copilot.css";

type PanelView = "conversation" | "history" | "profile" | "agent" | "gems" | "research" | "briefing" | "images" | "decks" | "connectors";

/*
 * Copilot's side panel beside every app, as Gemini's in Google Workspace: its header with a new conversation, the
 * history and the person's agent.md, quick-launch tools (Gems, Research, Briefing, Images, Decks, Connectors),
 * and the conversation below (docs/ui/copilot.md).
 */
export default function Panel({ close }: SidePanelProps) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const { agent } = useAgent();
  const [view, setView] = useState<PanelView>("conversation");
  useEffect(() => {
    if (!modelsConfigured && view === "briefing") setView("conversation");
  }, [modelsConfigured, view]);
  const titles: Record<PanelView, string> = {
    conversation: "copilot.panelTitle",
    history: "copilot.conversations",
    profile: "copilot.profile.title",
    agent: "copilot.agent.title",
    gems: "copilot.bp29.mode.gems",
    research: "copilot.bp29.mode.research",
    briefing: "copilot.bp29.mode.briefing",
    images: "copilot.bp29.mode.images",
    decks: "copilot.bp29.mode.decks",
    connectors: "copilot.bp29.mode.connectors",
  };
  return <div className="cp-panel">
    <header className="cp-header">
      {view === "conversation"
        ? <span className="cp-mark"><AgentMark/></span>
        : <button type="button" className="cp-icon" aria-label={t("copilot.back")} title={t("copilot.back")} onClick={() => setView("conversation")}><ArrowLeft size={20}/></button>}
      <h2 className="cp-title">{view === "conversation" && agent ? agent.name : t(titles[view])}</h2>
      {view === "conversation" && <>
        <button type="button" className="cp-icon" aria-label={t("copilot.newConversation")} title={t("copilot.newConversation")} onClick={startOver}><Plus size={20}/></button>
        <button type="button" className="cp-icon" aria-label={t("copilot.conversations")} title={t("copilot.conversations")} onClick={() => setView("history")}><HistoryIcon size={20}/></button>
        <button type="button" className="cp-icon" aria-label={t("copilot.profile.title")} title={t("copilot.profile.title")} onClick={() => setView("profile")}><SlidersHorizontal size={20}/></button>
      </>}
      <button type="button" className="cp-icon" aria-label={t("copilot.close")} title={t("copilot.close")} onClick={close}><X size={20}/></button>
    </header>
    {view === "conversation" && <>
      <div className="cp-bp-quickbar" aria-label={t("copilot.bp29.modes.label")}>
        <button type="button" className="cp-bp-quick" onClick={() => setView("gems")}>{t("copilot.bp29.mode.gems")}</button>
        <button type="button" className="cp-bp-quick" onClick={() => setView("research")}>{t("copilot.bp29.mode.research")}</button>
        {modelsConfigured && <button type="button" className="cp-bp-quick" onClick={() => setView("briefing")}>{t("copilot.bp29.mode.briefing")}</button>}
        <button type="button" className="cp-bp-quick" onClick={() => setView("images")}>{t("copilot.bp29.mode.images")}</button>
        <button type="button" className="cp-bp-quick" onClick={() => setView("decks")}>{t("copilot.bp29.mode.decks")}</button>
        <button type="button" className="cp-bp-quick" onClick={() => setView("connectors")}>{t("copilot.bp29.mode.connectors")}</button>
      </div>
      <BackgroundWork/>
      <Conversation onAgent={() => setView("agent")}/>
    </>}
    {view === "history" && <div className="cp-pane"><History onOpen={() => setView("conversation")}/></div>}
    {view === "profile" && <div className="cp-pane"><Profile/></div>}
    {view === "agent" && <div className="cp-pane"><AgentSettings/></div>}
    {view === "gems" && <div className="cp-pane"><GemsPanel/></div>}
    {view === "research" && <div className="cp-pane"><ResearchPanel/></div>}
    {view === "briefing" && modelsConfigured && <div className="cp-pane"><BriefingPanel/></div>}
    {view === "images" && <div className="cp-pane"><ImageStudio/></div>}
    {view === "decks" && <div className="cp-pane"><DeckCreator/></div>}
    {view === "connectors" && <div className="cp-pane"><ConnectionsOverview/></div>}
  </div>;
}
