import { useMemo, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import { Compass, History, Plus, Workflow } from "@open-workspace/client-core/ui/icons";
import { api, useLoaded } from "./api";
import { FlowEditor } from "./Editor";
import { Activity, Discover, MyFlows, useCreateFlow } from "./Home";
import { RunPage } from "./Run";
import { ReportDeliveryPage } from "./ShareReport";
import "./flows.css";

/*
 * The Flows app at its own address (FLW-001), after Workspace Studio: a column with Discover, My flows and Activity,
 * the page of the one chosen, and a flow's editor or a run on a page of their own. `#/flows` is Discover,
 * `#/flows/mine` and `#/flows/activity` the others, `#/flows/f/<id>` a flow and `#/flows/r/<id>` a run.
 */
export default function Flows({ app, route }: AppPageProps) {
  const t = useT();
  const me = useSession()?.principal?.user.id;
  const [problem, setProblem] = useState("");
  const { creating, create } = useCreateFlow(setProblem);
  const [, , place = "", id = "", digest = ""] = route.split("/");
  if (place === "report" && /^[\w.~-]+$/.test(id) && /^[a-f0-9]{64}$/.test(digest)) return <div className="ph fl-shell"><ProductBar app={app}/>
    <ReportDeliveryPage key={id + digest} report={{ file: id, digest }}/></div>;
  if (place === "f" && id) {
    return <div className="ph fl-shell"><ProductBar app={app}/><FlowEditor key={id} id={id} back="#/flows/mine" me={me}/></div>;
  }
  if (place === "r" && id) return <div className="ph fl-shell"><ProductBar app={app}/><RunOf key={id} id={id} me={me}/></div>;
  const page = place === "mine" ? "mine" : place === "activity" ? "activity" : "discover";
  return <div className="ph fl-shell">
    <ProductBar app={app}/>
    <div className="fl-body">
      <nav className="fl-nav" aria-label={t("flows.nav.label")}>
        <button type="button" className="fl-create" aria-label={t("flows.nav.create")} title={t("flows.nav.create")} disabled={creating} onClick={create}>
          <Plus size={24}/><span>{t("flows.nav.create")}</span></button>
        <a href="#/flows" aria-current={page === "discover" ? "page" : undefined}><Compass size={20} filled={page === "discover"}/>{t("flows.nav.discover")}</a>
        <a href="#/flows/mine" aria-current={page === "mine" ? "page" : undefined}><Workflow size={20} filled={page === "mine"}/>{t("flows.nav.mine")}</a>
        <a href="#/flows/activity" aria-current={page === "activity" ? "page" : undefined}><History size={20}/>{t("flows.nav.activity")}</a>
      </nav>
      <main className="fl-main">
        {problem && <p role="alert" className="fl-error">{problem}</p>}
        {page === "discover" ? <Discover/> : page === "mine" ? <MyFlows me={me}/> : <Activity/>}
      </main>
    </div>
  </div>;
}

function RunOf({ id, me }: { id: string; me?: string }) {
  const loaded = useLoaded(() => Promise.all([api.functions(), api.starters()]), []);
  const functions = useMemo(() => new Map((loaded.value?.[0] ?? []).map((fn) => [fn.name, fn])), [loaded.value]);
  return <RunPage id={id} functions={functions} starters={loaded.value?.[1] ?? []} me={me}/>;
}
