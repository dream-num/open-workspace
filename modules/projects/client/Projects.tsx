import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { focusSecretaryComposer } from "@open-workspace/client-core/surface";
import { lazy, useEffect, useState } from "react";
import { useSession, useModelsConfigured } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDateTime } from "@open-workspace/client-core/model";
import { useProjectIdentity } from "@open-workspace/client-core/project-identity";
import { errorText } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { FolderKanban, Plus, Search } from "@open-workspace/client-core/ui/icons";
import type { ProjectRecord } from "@open-workspace/core/projects";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { projectApi, type ProjectListScope } from "./project-api";
import { ProjectDashboard } from "./ProjectDashboard";
import { ProjectForm } from "./ProjectForm";
import "./records.css";
import "./projects.css";

const Records = lazy(() => import("./Records"));
const home = "#/projects";
const href = (id: string) => home + "/p/" + encodeURIComponent(id);

export default function Projects(props: AppPageProps) {
  const { app, route, files } = props;
  const locale = useLocale();
  const identity = useProjectIdentity();
  const session = useSession();
  const [, view, id] = route.split("?")[0].split("/").filter(Boolean);
  const params = new URLSearchParams(route.split("?")[1]);
  if ((view && view !== "p") || params.has("decision")) return <Records {...props}/>;
  const currentUserId = identity.snapshot?.userId ?? session?.principal?.user.id;
  const workspaceId = identity.snapshot?.workspaceId ?? session?.principal?.workspace?.id;
  return <PageSurface mode="workspace" app={app} className="ph prj-page" chrome={{ bodyClassName: "prj-layout" }}>
    <main className="prj-main">
      {id ? <ProjectDashboard key={id} view={params.get("section")} projectId={decodeURIComponent(id)} files={files} locale={locale}
        currentUserId={currentUserId} onBack={() => { location.hash = home; }}/>
        : <ProjectList create={params.get("create") === "project"} workspaceId={workspaceId} currentUserId={currentUserId}/>}
    </main>
  </PageSurface>;
}

function ProjectList({ workspaceId, currentUserId, create }: { workspaceId?: string; currentUserId?: string; create: boolean }) {
  const t = useT();
  const locale = useLocale();
  const identity = useProjectIdentity();
  const configured = useModelsConfigured();
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    if (!create || !workspaceId || !identity.canInitiateGoal) return;
    setCreating(true);
    window.history.replaceState(null, "", home);
  }, [create, workspaceId, identity.canInitiateGoal]);
  const [state, setState] = useState<"active" | "archived">("active");
  const [data, setData] = useState<Pick<ProjectRecord, "id" | "title" | "summary" | "updatedAt">[]>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [scope, setScope] = useState<ProjectListScope>("all");
  const [search, setSearch] = useState("");
  useEffect(() => {
    let active = true;
    setData(undefined);
    setError("");
    void projectApi.listCards({ state, scope, limit: 200 }).then(result => {
      if (active) setData(result.cards);
    }).catch(reason => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, [state, scope, attempt, workspaceId, currentUserId]);
  const query = search.trim().toLocaleLowerCase(locale);
  const projects = data?.filter(project => [project.title, project.summary ?? ""]
    .some(value => value.toLocaleLowerCase(locale).includes(query)));
  return <>
    <header className="prj-heading">
      <h1>{t("projects.mine")}</h1>
      <div className="prj-actions">
        <a href="#/projects/records">{t("projects.register")}</a>
        {identity.canInitiateGoal && configured && <button type="button" className="text-button"
          onClick={() => focusSecretaryComposer({ starter: t("projects.secretary.prompt") })}>
          <AgentEntryMark size={16}/>{t("projects.secretary.start")}
        </button>}
        {identity.canInitiateGoal && workspaceId && <button type="button" className="primary" onClick={() => setCreating(true)}>
          <Plus size={18} aria-hidden/>{t("projects.create")}
        </button>}
      </div>
    </header>
    <div className="prj-bar">
      <div className="prj-actions">
        <SelectControl value={scope} aria-label={t("projects.filter.scope")} onChange={e => setScope(e.target.value as ProjectListScope)}>
          {(["all", "mine", "shared", "team"] as const).map(key => <option key={key} value={key}>{t(`projects.filter.${key}`)}</option>)}
        </SelectControl>
        {(["active", "archived"] as const).map(filter => <button type="button" className="text-button"
          key={filter} aria-pressed={state === filter} onClick={() => setState(filter)}>
          {t(filter === "active" ? "projects.active" : "projects.archived")}
        </button>)}
      </div>
      <label className="prj-search"><Search size={18} aria-hidden/>
        <input type="search" placeholder={t("projects.search")} aria-label={t("projects.search")}
          value={search} onChange={event => setSearch(event.target.value)}/>
      </label>
    </div>
    {!projects ? error ? <div className="error" role="alert">{error}
      <button className="text-button" onClick={() => setAttempt(n => n + 1)}>{t("workspace.tryAgain")}</button>
    </div> : <LoadingBar placement="list" label={t("projects.loading")}/> : projects.length ? <ul className="prj-list">
      {projects.map(project => <li key={project.id}>
        <a href={href(project.id)} className="prj-row">
          <FolderKanban size={24} aria-hidden/>
          <div className="prj-info">
            <strong><UserText>{project.title}</UserText></strong>
            {project.summary && <span><UserText>{project.summary}</UserText></span>}
          </div>
          <span className="prj-muted">{t("projects.updated", { date: displayDateTime(Date.parse(project.updatedAt), locale) })}</span>
        </a>
      </li>)}
    </ul> : <div className="prj-empty">
      <FolderKanban size={48} aria-hidden/>
      <p>{t(query ? "projects.noMatches" : state === "active" ? "projects.empty" : "projects.noArchive")}</p>
    </div>}
    {creating && workspaceId && <ProjectForm workspaceId={workspaceId} currentUserId={currentUserId}
      close={() => setCreating(false)} saved={project => { location.hash = href(project.id); }}/>}
  </>;
}
