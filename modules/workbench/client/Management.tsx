import { useCallback, useEffect, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { displayNumber } from "@open-workspace/client-core/localization";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { ArrowLeft, CalendarDays, ChevronRight, CircleCheck, ClipboardList, Cloud, FolderKanban, MessageSquare, RefreshCw, ShieldCheck, Sparkles, Users, Workflow } from "@open-workspace/client-core/ui/icons";
import { adminRoleEvents } from "@open-workspace/core/admin-roles";
import { departmentEvents } from "@open-workspace/core/departments";
import { groupBusinessEvents } from "@open-workspace/core/groups";
import { serviceAccountEvents } from "@open-workspace/core/service-account";
import { requestEvents } from "@open-workspace/core/request";
import { managementReaders, type Duty, type ManagementData, type ManagementSource } from "./responsibilities";
import "./management.css";

const icons = {
  agents: Sparkles, groups: Users, chat: MessageSquare, projects: FolderKanban, drive: Cloud,
  calendar: CalendarDays, approvals: ClipboardList, flows: Workflow, requests: ShieldCheck, admin: ShieldCheck,
};
const changes = [
  ...requestEvents.map(event => event.type), adminRoleEvents.assignmentChanged.type, departmentEvents.adminScopeChanged.type,
  groupBusinessEvents.groupMemberChanged.type, groupBusinessEvents.groupJoinRequested.type, groupBusinessEvents.groupJoinDecided.type,
  groupBusinessEvents.groupModerationDecided.type, serviceAccountEvents.changed.type,
  ...["changed", "removed"].map(action => `chat.member.${action}`),
  ...["changed", "departed"].map(action => `organization.member.${action}`),
];

function useResponsibilities(sources: ManagementSource[], files: WorkspaceFile[], me: string) {
  const t = useT();
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<ManagementData>({});
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  useLiveEvents(changes, refresh, refresh);
  useEffect(() => {
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    const readers = managementReaders(me, files, controller.signal, t("workbench.untitled"));
    const queue = [...sources];
    setData({});
    async function next() {
      let source;
      while (!controller.signal.aborted && (source = queue.shift())) {
        const id = source;
        const result = await readers[id]().catch(() => null);
        if (!controller.signal.aborted) setData(current => ({ ...current, [id]: result }));
      }
    }
    void Promise.all([next(), next(), next()]);
    return () => controller.abort();
  }, [sources, files, revision, me, t]);
  return { data, refresh };
}

function DutyRow({ duty, source }: { duty: Duty; source: ManagementSource }) {
  const t = useT();
  const Icon = icons[source];
  return <a className="wb-row wb-duty" data-duty={duty.role} href={duty.href}>
    <span className={"wb-symbol wb-" + source}><Icon size={18} aria-hidden/></span>
    <span className="wb-copy"><bdi>{duty.title}</bdi>
      <small>{source === "requests" ? duty.detail : <>{t(`workbench.manage.${source}`)}{duty.detail && <> · <bdi>{duty.detail}</bdi></>}</>}</small>
    </span>
    <span className="wb-duty-role">{t(`workbench.manage.${duty.role}`, { count: duty.count ?? 1 })}</span>
    <ChevronRight size={16} aria-hidden/>
  </a>;
}

interface Props {
  sources: ManagementSource[];
  me: string;
  files: WorkspaceFile[];
  query: string;
  clearQuery: () => void;
}

export function Management({ sources, me, files, query, clearQuery }: Props) {
  const t = useT();
  const locale = useLocale();
  const { data, refresh } = useResponsibilities(sources, files, me);
  const [selected, select] = useState<ManagementSource>();
  const [limit, setLimit] = useState(20);
  const loading = sources.some(id => data[id] === undefined);
  const missing = sources.filter(id => data[id] === null);
  const shown = sources.filter(source => data[source]?.rows.length);
  const active = selected && shown.includes(selected) ? selected : undefined;
  const all = shown.flatMap(source => data[source]!.rows.map(duty => ({ duty, source })));
  const term = query.trim().toLocaleLowerCase(locale);
  const rows = all.filter(({ duty, source }) => (!active || active === source)
    && (!term || [duty.title, duty.detail, t(`workbench.manage.${source}`)].some(text => text?.toLocaleLowerCase(locale).includes(term))));
  const attention = sources.flatMap(source => (data[source]?.attention ?? []).map(duty => ({ duty, source })));
  const handovers = attention.filter(row => row.duty.role === "handover");
  const requests = attention.filter(row => row.duty.role !== "handover");
  const list = (items: typeof all) => items.map(({ duty, source }) => <DutyRow key={duty.href} duty={duty} source={source}/>);
  const filter = (id?: ManagementSource) => { select(id); setLimit(20); };
  return <main className="wb-main wb-management" aria-label={t("workbench.manage.title")}>
    <header className="wb-heading">
      <a href="#/workbench" className="wb-back wb-return" aria-label={t("workbench.overview")} title={t("workbench.overview")}><ArrowLeft size={20}/></a>
      <h1>{t("workbench.manage.title")}</h1>
      <button type="button" className="wb-refresh" disabled={loading} onClick={refresh}>
        <RefreshCw size={16} aria-hidden/>{t("workbench.refresh")}
      </button>
    </header>
    <section className="wb-primary" aria-label={t("workbench.manage.resources")}>
      <div className="wb-section-top wb-duty-tools">
        <h2>{t("workbench.manage.resources")}{!loading && all.length > 0 && <small>{displayNumber(all.length)}</small>}</h2>
        {shown.length > 1 && <SelectControl aria-label={t("workbench.manage.filter")} value={active ?? ""}
          onChange={event => filter(shown.find(id => id === event.target.value))}>
          <option value="">{t("workbench.manage.all")}</option>
          {shown.map(id => <option key={id} value={id}>{t("workbench.manage.appCount", {
            app: t(`workbench.manage.${id}`), count: data[id]!.rows.length,
          })}</option>)}
        </SelectControl>}
      </div>
      {list(rows.slice(0, limit))}
      {rows.length > limit && <button type="button" onClick={() => setLimit(n => n + 20)}>{t("workbench.loadMore")}</button>}
      {loading && <LoadingBar label={t("workbench.loading")}/>}
      {!loading && !rows.length && !missing.length && <div className="wb-duty-empty">
        <span className="wb-symbol wb-calendar"><ClipboardList size={24} aria-hidden/></span>
        <p role="status">{t(term ? "workbench.manage.noMatch" : "workbench.manage.empty")}</p>
        {term ? <button type="button" onClick={() => { clearQuery(); filter(); }}>{t("workbench.manage.reset")}</button>
          : <div className="wb-duty-links">
              {sources.includes("groups") && <a href="#/groups" className="wb-back"><Users size={16}/>{t("workbench.manage.openGroups")}</a>}
              {sources.includes("projects") && <a href="#/projects" className="wb-back"><FolderKanban size={16}/>{t("workbench.manage.openProjects")}</a>}
            </div>}
      </div>}
      {missing.length > 0 && <p role="alert">{t("workbench.manage.failed", { apps: missing.map(id => t(`workbench.manage.${id}`)).join(" · ") })}</p>}
      {data.projects?.more && <a className="wb-back" href={data.projects.more}>{t("workbench.manage.moreProjects")}</a>}
    </section>
    <aside className="wb-side">
      {(sources.includes("requests") || sources.includes("groups")) && <section aria-label={t("workbench.manage.pending")}>
        <div className="wb-section-top"><h2>{t("workbench.manage.pending")}</h2>
          {sources.includes("requests") && <a href="#/requests">{t("workbench.manage.requests")}<ChevronRight size={16}/></a>}
        </div>
        {list(requests)}
        {!loading && !requests.length && data.requests !== null && data.groups !== null && !data.requests?.more &&
          <div className="wb-duty-clear"><CircleCheck size={18}/>{t("workbench.manage.clear")}</div>}
        {data.requests?.more && <a className="wb-back" href={data.requests.more}>{t("workbench.manage.moreRequests")}</a>}
      </section>}
      {data.agents?.managesAgents && <section aria-label={t("workbench.manage.transfer")}>
        <h2>{t("workbench.manage.transfer")}</h2>
        {list(handovers)}
        {data.agents && !handovers.length && <p>{t("workbench.manage.noTransfer")}</p>}
      </section>}
      {data.admin?.admin && <a href={data.admin.admin} className="wb-row wb-admin-entry">
        <ShieldCheck size={20}/><bdi>{t("workbench.manage.admin")}</bdi><ChevronRight size={16}/>
      </a>}
    </aside>
  </main>;
}
