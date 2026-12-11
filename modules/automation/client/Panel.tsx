import { useId, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPanelProps } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { ExternalLink } from "@open-workspace/client-core/ui/icons";
import { Activity, Discover, MyFlows } from "./Home";
import "./flows.css";

/*
 * The Flows panel beside Chat (FLW-001, FAT-01), as Workspace Studio's opens beside Gemini's: the app's
 * Discover, My flows and Activity, smaller, and the way to the app itself. A flow a person runs is run from here.
 */
const tabs = ["discover", "mine", "activity"] as const;

export default function FlowsPanel(_props: AppPanelProps) {
  const t = useT();
  const me = useSession()?.principal?.user.id;
  const [tab, setTab] = useState<(typeof tabs)[number]>("discover");
  const prefix = useId();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  return <div className="fl-panel">
    <div className="fl-panel-tabs" role="tablist" aria-label={t("flows.nav.label")}>
      {tabs.map((each, index) => <button key={each} type="button" role="tab" id={`${prefix}-${each}`} aria-controls={`${prefix}-panel`}
        ref={(button) => { buttons.current[index] = button; }} tabIndex={tab === each ? 0 : -1} aria-selected={tab === each}
        onKeyDown={(event) => {
          const destination = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
          if (destination === undefined) return;
          event.preventDefault(); setTab(tabs[destination]); buttons.current[destination]?.focus();
        }} onClick={() => setTab(each)}><span>{t(each === "mine" ? "flows.nav.label" : `flows.nav.${each}`)}</span></button>)}
    </div>
    <div role="tabpanel" id={`${prefix}-panel`} aria-labelledby={`${prefix}-${tab}`}>
      {tab === "discover" ? <Discover compact/> : tab === "mine" ? <MyFlows compact me={me} onRan={() => setTab("activity")}/> : <Activity compact/>}
    </div>
    <a className="fl-text-button fl-panel-open" href={tab === "discover" ? "#/flows" : `#/flows/${tab}`}><ExternalLink size={16}/>{t("flows.panel.openApp")}</a>
  </div>;
}
