import { lazy, Suspense, useEffect, useState } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import { UnifiedSearch } from "@open-workspace/client-core/knowledge";
import { Plus } from "@open-workspace/client-core/ui/icons";
import { AgentSettings } from "./Agent";
import { BackgroundWork } from "./BackgroundWork";
import { Conversation } from "./Conversation";
import { History } from "./History";
import { Profile } from "./Profile";
import { Skills } from "./Skills";
import { useAgent } from "./agent-store";
import { startOver } from "./store";
import "./copilot.css";

const Notebooks = lazy(() => import("./Notebooks"));

type Tab = "history" | "search" | "notebooks" | "profile" | "agent" | "skills";

function routeTab(route: string): { tab: Tab; notebookId?: string } {
  const [, , section, sub] = route.split("/");
  if (section === "search") return { tab: "search" };
  if (section === "notebooks") return { tab: "notebooks", notebookId: sub ? decodeURIComponent(sub) : undefined };
  return { tab: "history" };
}

/*
 * Copilot's own page, the global entry (COP-01), laid out as Drive's "Ask Gemini" page (docs/ui/copilot.md): a column
 * of the person's conversations on the left and the conversation in a panel beside it, sharing the side panel's
 * conversation and runs, alongside unified Search and Research Notebooks (BP35).
 */
export default function Page({ app, route }: AppPageProps) {
  const t = useT();
  const { agent } = useAgent();
  const title = agent ? t("copilot.askNamed", { name: agent.name }) : t("copilot.pageTitle");
  const initial = routeTab(route);
  const [tab, setTab] = useState<Tab>(initial.tab);
  useEffect(() => {
    const next = routeTab(route);
    if (next.tab !== "history") setTab(next.tab);
  }, [route]);

  const wideTool = tab === "search" || tab === "notebooks";

  return <div className="cp-page">
    <ProductBar app={app}/>
    <div className="cp-page-body">
      <aside className="cp-sources">
        <button type="button" className="cp-new" onClick={() => { setTab("history"); startOver(); }}><Plus size={20}/>{t("copilot.newConversation")}</button>
        <div className="cp-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "history"} onClick={() => setTab("history")}>{t("copilot.conversations")}</button>
          <button type="button" role="tab" aria-selected={tab === "search"} onClick={() => setTab("search")}>{t("copilot.search.title")}</button>
          <button type="button" role="tab" aria-selected={tab === "notebooks"} onClick={() => setTab("notebooks")}>{t("copilot.notebooks.title")}</button>
          <button type="button" role="tab" aria-selected={tab === "profile"} onClick={() => setTab("profile")}>{t("copilot.profile.title")}</button>
          <button type="button" role="tab" aria-selected={tab === "agent"} onClick={() => setTab("agent")}>{t("copilot.agent.title")}</button>
          <button type="button" role="tab" aria-selected={tab === "skills"} onClick={() => setTab("skills")}>{t("copilot.skills.title")}</button>
        </div>
        {!wideTool && (
          <div className="cp-sources-body" role="tabpanel">
            {tab === "history" ? <History/> : tab === "profile" ? <Profile/> : tab === "skills" ? <Skills/> : <AgentSettings/>}
          </div>
        )}
      </aside>
      <main className="cp-main" aria-label={tab === "search" ? t("copilot.search.title") : tab === "notebooks" ? t("copilot.notebooks.heading") : title}>
        {tab === "search" ? <UnifiedSearch/> : tab === "notebooks" ? (
          <Suspense fallback={null}><Notebooks initialId={initial.notebookId}/></Suspense>
        ) : <>
          <h1 className="cp-page-title">{title}</h1>
          <BackgroundWork/>
          <Conversation wide onAgent={() => setTab("agent")}/>
        </>}
      </main>
    </div>
  </div>;
}
