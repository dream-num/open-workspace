import { useEffect, useRef, useState } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import type { SidePanelProps } from "@open-workspace/client-core/apps";
import { watchSecretaryRequests } from "@open-workspace/client-core/surface";
import { useT } from "@open-workspace/client-core/i18n";
import {
  ArrowLeft,
  EllipsisVertical,
  ExternalLink,
  Fit,
  History as HistoryIcon,
  Link,
  Maximize,
  Plus,
  Search,
  SlidersHorizontal,
  Volume2,
  X,
} from "@open-workspace/client-core/ui/icons";
import { AgentMark } from "./AgentIntro";
import { useAgent } from "./agent-store";
import { BackgroundWork } from "./BackgroundWork";
import { BriefingPanel } from "./BriefingPanel";
import { ConnectionsOverview } from "./ConnectionsOverview";
import { Conversation } from "./Conversation";
import { GemsPanel } from "./GemsPanel";
import { History } from "./History";
import { PersonalSettingsModal, type PersonalSettingsTab } from "./PersonalSettingsModal";
import { ResearchPanel } from "./ResearchPanel";
import { openFullPage } from "./page-navigation";
import { startOver } from "./store";
import "./copilot.css";

type PanelView = "conversation" | "history" | "gems" | "research" | "briefing" | "connectors";

/*
 * Copilot's side panel beside every app (Option A): a crisp single-row header with new conversation, history,
 * a compact Tools overflow menu, personal settings and a direct way to open the full conversation page.
 */
export default function Panel({ close, expanded, toggleExpand }: SidePanelProps) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const { agent } = useAgent();
  const [view, setView] = useState<PanelView>("conversation");
  const [toolsOpen, setToolsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<PersonalSettingsTab>();
  const toolsRef = useRef<HTMLDivElement>(null);
  useEffect(() => watchSecretaryRequests(() => { setToolsOpen(false); setView("conversation"); }), []);

  useEffect(() => {
    if (!modelsConfigured && view === "briefing") setView("conversation");
  }, [modelsConfigured, view]);

  useEffect(() => {
    if (!toolsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!toolsRef.current?.contains(event.target as Node)) setToolsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setToolsOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [toolsOpen]);

  const titles: Record<PanelView, string> = {
    conversation: "copilot.panelTitle",
    history: "copilot.conversations",
    gems: "copilot.bp29.mode.gems",
    research: "copilot.bp29.mode.research",
    briefing: "copilot.bp29.mode.briefing",
    connectors: "copilot.bp29.mode.connectors",
  };

  const openView = (next: PanelView) => {
    setToolsOpen(false);
    setView(next);
  };

  const openFullCopilot = () => {
    setToolsOpen(false);
    openFullPage();
    close();
  };

  return <div className="cp-panel" data-expanded={expanded ? "true" : undefined}>
    <header className="cp-header">
      {view === "conversation"
        ? <span className="cp-mark"><AgentMark/></span>
        : <button type="button" className="cp-icon" aria-label={t("copilot.back")} title={t("copilot.back")} onClick={() => setView("conversation")}><ArrowLeft size={20} aria-hidden/></button>}
      <h2 className="cp-title">{view === "conversation" && agent ? agent.name : t(titles[view])}</h2>
      {view === "conversation" && <div className="cp-header-actions">
        <button type="button" className="cp-icon" aria-label={t("copilot.newConversation")} title={t("copilot.newConversation")} onClick={startOver}><Plus size={20} aria-hidden/></button>
        <button type="button" className="cp-icon" aria-label={t("copilot.conversations")} title={t("copilot.conversations")} onClick={() => openView("history")}><HistoryIcon size={20} aria-hidden/></button>
        <div className="cp-menu-wrap" ref={toolsRef}>
          <button
            type="button"
            className="cp-icon"
            aria-label={t("copilot.tools.menu")}
            title={t("copilot.tools.menu")}
            aria-haspopup="menu"
            aria-expanded={toolsOpen}
            onClick={() => setToolsOpen((open) => !open)}
          >
            <EllipsisVertical size={20} aria-hidden/>
          </button>
          {toolsOpen && <div className="cp-popover-menu" role="menu" aria-label={t("copilot.tools.menu")}>
            <button type="button" role="menuitem" className="cp-menu-item" onClick={() => openView("gems")}>
              <AgentEntryMark size={16}/>
              <span>{t("copilot.bp29.mode.gems")}</span>
            </button>
            <button type="button" role="menuitem" className="cp-menu-item" onClick={() => openView("research")}>
              <Search size={16} aria-hidden/>
              <span>{t("copilot.bp29.mode.research")}</span>
            </button>
            {modelsConfigured && <button type="button" role="menuitem" className="cp-menu-item" onClick={() => openView("briefing")}>
              <Volume2 size={16} aria-hidden/>
              <span>{t("copilot.bp29.mode.briefing")}</span>
            </button>}
            <button type="button" role="menuitem" className="cp-menu-item" onClick={() => openView("connectors")}>
              <Link size={16} aria-hidden/>
              <span>{t("copilot.bp29.mode.connectors")}</span>
            </button>
            {toggleExpand && !expanded && <>
              <hr className="cp-menu-divider"/>
              <button type="button" role="menuitem" className="cp-menu-item" onClick={() => { setToolsOpen(false); toggleExpand(); }}>
                <Maximize size={16} aria-hidden/>
                <span>{t("copilot.expand")}</span>
              </button>
            </>}
          </div>}
        </div>
        <button
          type="button"
          className="cp-icon"
          aria-label={t("copilot.settings.title")}
          title={t("copilot.settings.title")}
          onClick={() => { setToolsOpen(false); setSettingsTab("agent"); }}
        >
          <SlidersHorizontal size={20} aria-hidden/>
        </button>
        <button type="button" className="cp-icon" aria-label={t("copilot.tools.openFull")} title={t("copilot.tools.openFull")} onClick={openFullCopilot}>
          <ExternalLink size={20} aria-hidden/>
        </button>
      </div>}
      {toggleExpand && (view !== "conversation" || expanded) && <button
        type="button"
        className="cp-icon"
        aria-label={t(expanded ? "copilot.dockToSide" : "copilot.expand")}
        title={t(expanded ? "copilot.dockToSide" : "copilot.expand")}
        aria-pressed={Boolean(expanded)}
        onClick={toggleExpand}
      >
        {expanded ? <Fit size={20} aria-hidden/> : <Maximize size={20} aria-hidden/>}
      </button>}
      <button type="button" className="cp-icon" aria-label={t("copilot.close")} title={t("copilot.close")} onClick={close}><X size={20} aria-hidden/></button>
    </header>
    {view === "conversation" && <>
      <BackgroundWork/>
      <Conversation wide={expanded} onAgent={() => setSettingsTab("agent")}/>
    </>}
    {view === "history" && <div className="cp-pane"><History onOpen={() => setView("conversation")}/></div>}
    {view === "gems" && <div className="cp-pane"><GemsPanel/></div>}
    {view === "research" && <div className="cp-pane"><ResearchPanel/></div>}
    {view === "briefing" && modelsConfigured && <div className="cp-pane"><BriefingPanel/></div>}
    {view === "connectors" && <div className="cp-pane"><ConnectionsOverview/></div>}
    <PersonalSettingsModal open={settingsTab} onClose={() => setSettingsTab(undefined)}/>
  </div>;
}
