import { useState } from "react";
import type { SidePanelProps } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { ArrowLeft, History as HistoryIcon, Plus, SlidersHorizontal, X } from "@open-workspace/client-core/ui/icons";
import { AgentSettings } from "./Agent";
import { AgentMark } from "./AgentIntro";
import { useAgent } from "./agent-store";
import { BackgroundWork } from "./BackgroundWork";
import { Conversation } from "./Conversation";
import { History } from "./History";
import { Profile } from "./Profile";
import { startOver } from "./store";
import "./copilot.css";

/*
 * Copilot's side panel beside every app, as Gemini's in Google Workspace: its header with a new conversation, the
 * history and the person's agent.md, and the conversation below (docs/ui/copilot.md).
 */
export default function Panel({ close }: SidePanelProps) {
  const t = useT();
  const { agent } = useAgent();
  const [view, setView] = useState<"conversation" | "history" | "profile" | "agent">("conversation");
  const titles = { conversation: "copilot.panelTitle", history: "copilot.conversations", profile: "copilot.profile.title", agent: "copilot.agent.title" } as const;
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
    {view === "conversation" && <><BackgroundWork/><Conversation onAgent={() => setView("agent")}/></>}
    {view === "history" && <div className="cp-pane"><History onOpen={() => setView("conversation")}/></div>}
    {view === "profile" && <div className="cp-pane"><Profile/></div>}
    {view === "agent" && <div className="cp-pane"><AgentSettings/></div>}
  </div>;
}
