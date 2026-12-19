import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { Avatar } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonChip, PersonName } from "@open-workspace/client-core/people/PersonCard";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowUp, Building, ChevronDown, ChevronRight, Users as UsersIcon } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  departmentCapabilities, type Department, type OrgChartPerson, type OrgChartView,
} from "@open-workspace/core/departments";
import type { Member } from "@open-workspace/core/organization";
import { capability, Failure, Heading, useReader, useRefusal } from "./shared";

/*
 * Directory › Org chart (BP51 Step C; DEP-024): interactive organizational chart displaying reporting lines
 * from `managerId` and department heads, with expand/collapse, department filter, and PersonCard integration.
 */

const orgChartPath = "#/admin/p/organization.orgchart";

function userFromRoute(route: string): string | undefined {
  const first = route.split("/")[0];
  if (!first) return undefined;
  try { return decodeURIComponent(first); } catch { return undefined; }
}

export default function OrgChart({ route }: AdminPageProps) {
  const t = useT();
  const idPrefix = useId();
  const reader = useReader();
  const refusal = useRefusal();
  const refusalRef = useRef(refusal);
  refusalRef.current = refusal;

  const routeUserId = userFromRoute(route);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [departmentId, setDepartmentId] = useState<string>("");
  const [focusUserId, setFocusUserId] = useState<string | undefined>(routeUserId);
  const [chart, setChart] = useState<OrgChartView>();
  const [failure, setFailure] = useState("");
  const [reportsExpanded, setReportsExpanded] = useState(true);

  useEffect(() => {
    if (routeUserId) setFocusUserId(routeUserId);
  }, [routeUserId]);

  useEffect(() => {
    let live = true;
    void Promise.all([
      capability<{ departments: Department[] }>(departmentCapabilities.list.id, {}),
      capability<Member[]>("organization.member.list", {}).catch(() => [] as Member[]),
    ]).then(([deptRes, memberRes]) => {
      if (!live) return;
      setDepartments(deptRes.departments);
      setMembers(memberRes.filter((member) => member.state === "active" && member.role !== "guest"));
    }).catch((error: unknown) => {
      if (live) setFailure(refusalRef.current(error));
    });
    return () => { live = false; };
  }, []);

  const loadChart = useCallback(async () => {
    try {
      const input: { userId?: string; departmentId?: string } = {};
      if (focusUserId) input.userId = focusUserId;
      if (departmentId) input.departmentId = departmentId;
      const view = await capability<OrgChartView>(departmentCapabilities.orgChart.id, input);
      setChart(view);
      setFailure("");
    } catch (error) {
      setFailure(refusalRef.current(error));
    }
  }, [focusUserId, departmentId]);

  useEffect(() => {
    void loadChart();
  }, [loadChart]);

  const selectPerson = useCallback((userId: string) => {
    setFocusUserId(userId);
    setReportsExpanded(true);
    const nextHash = `${orgChartPath}/${encodeURIComponent(userId)}`;
    if (location.hash !== nextHash) location.hash = nextHash;
  }, []);

  const visibleDeptIds = useMemo(() => new Set(departments.map((dept) => dept.id)), [departments]);
  const sortedMembers = useMemo(() => {
    const allowed = chart?.directoryRestricted && !reader.administers
      ? members.filter((member) =>
          member.userId === reader.id
          || Boolean(member.primaryDepartmentId && visibleDeptIds.has(member.primaryDepartmentId))
          || Boolean(member.secondaryDepartmentIds?.some((id) => visibleDeptIds.has(id))),
        )
      : members;
    return [...allowed].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }, [members, chart?.directoryRestricted, reader.administers, reader.id, visibleDeptIds]);

  return <>
    <Heading title={t("organization.orgchart.title")} lead={t("organization.orgchart.lead")}>
      <a className="ad-button" href="#/admin/p/organization.units">
        <Building size={16}/>{t("organization.departments.title")}
      </a>
    </Heading>
    <Failure text={failure}/>

    <div className="og-orgchart-controls">
      <label className="og-orgchart-filter" htmlFor={`${idPrefix}-dept`}>
        <span>{t("organization.orgchart.filterDepartment")}</span>
        <SelectControl
          id={`${idPrefix}-dept`}
          className="og-select"
          value={departmentId}
          onChange={(event) => {
            setDepartmentId(event.target.value);
            setFocusUserId(undefined);
          }}>
          <option value="">{t("organization.orgchart.allDepartments")}</option>
          {departments.map((dept) => <option key={dept.id} value={dept.id}>
            {dept.displayPath ?? `/${dept.name}`}
          </option>)}
        </SelectControl>
      </label>

      {sortedMembers.length > 0 && <label className="og-orgchart-filter" htmlFor={`${idPrefix}-person`}>
        <span>{t("organization.orgchart.jumpPerson")}</span>
        <SelectControl
          id={`${idPrefix}-person`}
          className="og-select"
          value={focusUserId ?? chart?.focus?.userId ?? ""}
          onChange={(event) => { if (event.target.value) selectPerson(event.target.value); }}>
          {sortedMembers.map((member) => <option key={member.userId} value={member.userId}>
            {member.name}{member.title ? ` · ${member.title}` : ""}
          </option>)}
        </SelectControl>
      </label>}
    </div>

    {!chart && !failure && <LoadingBar label={t("organization.loading")}/>}

    {chart && !chart.focus && chart.roots.length === 0 && (
      <p className="ad-message">{t("organization.orgchart.empty")}</p>
    )}

    {chart && (chart.focus || chart.roots.length > 0) && <div className="og-orgchart-canvas">
      {chart.department && chart.department.heads.length > 0 && (
        <section className="og-dept-card og-orgchart-section" aria-label={t("organization.orgchart.departmentHeads")}>
          <div className="og-dept-subhead">
            <h2>{t("organization.orgchart.departmentHeads")} · {chart.department.displayPath ?? chart.department.name}</h2>
          </div>
          <div className="og-orgchart-grid">
            {chart.department.heads.map((head) => (
              <OrgPersonTile key={head.userId} person={head} onFocus={selectPerson} compact/>
            ))}
          </div>
        </section>
      )}

      {chart.focus && <>
        <section className="og-orgchart-section" aria-label={t("organization.orgchart.reportingChain")}>
          <h2 className="og-orgchart-heading">{t("organization.orgchart.reportingChain")}</h2>
          {chart.managers.length === 0
            ? <p className="og-hint">{t("organization.orgchart.topOfOrg")}</p>
            : <ol className="og-orgchart-chain">
                {chart.managers.map((manager) => (
                  <li key={manager.userId} className="og-orgchart-chain-item">
                    <button type="button" className="og-orgchart-chain-btn" onClick={() => selectPerson(manager.userId)}>
                      <ArrowUp size={14}/>
                      <PersonChip id={manager.userId} name={manager.name} picture={manager.picture} size={28} avatarOnly defer embedded/>
                      <span className="og-orgchart-chain-text">
                        <strong>{manager.name}</strong>
                        {manager.title && <small>{manager.title}</small>}
                      </span>
                      {manager.primaryDepartment?.displayPath && (
                        <span className="og-dept-badge">{manager.primaryDepartment.displayPath}</span>
                      )}
                    </button>
                  </li>
                ))}
              </ol>}
        </section>

        <section className="og-orgchart-section" aria-label={t("organization.orgchart.selectedPerson")}>
          <OrgFocusCard person={chart.focus}/>
        </section>

        <section className="og-dept-card og-orgchart-section" aria-label={t("organization.orgchart.directReports")}>
          <div className="og-dept-subhead">
            <h2>
              <UsersIcon size={18}/> {t("organization.orgchart.directReports")} ({chart.directReports.length})
            </h2>
            {chart.directReports.length > 0 && (
              <button
                type="button"
                className="ad-button"
                aria-expanded={reportsExpanded}
                onClick={() => setReportsExpanded((prev) => !prev)}>
                {reportsExpanded ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
                {reportsExpanded ? t("organization.orgchart.collapseReports") : t("organization.orgchart.expandReports")}
              </button>
            )}
          </div>
          {chart.directReports.length === 0
            ? <p className="og-hint">{t("organization.orgchart.noDirectReports")}</p>
            : reportsExpanded && <div className="og-orgchart-grid">
                {chart.directReports.map((report) => (
                  <OrgPersonTile key={report.userId} person={report} onFocus={selectPerson}/>
                ))}
              </div>}
        </section>

        {chart.peers.length > 0 && (
          <section className="og-dept-card og-orgchart-section" aria-label={t("organization.orgchart.peers")}>
            <div className="og-dept-subhead">
              <h2>{t("organization.orgchart.peers")} ({chart.peers.length})</h2>
            </div>
            <div className="og-orgchart-grid">
              {chart.peers.map((peer) => (
                <OrgPersonTile key={peer.userId} person={peer} onFocus={selectPerson} compact/>
              ))}
            </div>
          </section>
        )}
      </>}

      {chart.roots.length > 0 && (
        <section className="og-dept-card og-orgchart-section" aria-label={t("organization.orgchart.roots")}>
          <div className="og-dept-subhead">
            <h2>{t("organization.orgchart.roots")}</h2>
          </div>
          <div className="og-orgchart-grid">
            {chart.roots.map((root) => (
              <OrgPersonTile key={root.userId} person={root} onFocus={selectPerson} compact/>
            ))}
          </div>
        </section>
      )}
    </div>}
  </>;
}

function OrgFocusCard({ person }: { person: OrgChartPerson }) {
  const t = useT();
  return <article className="og-orgchart-focus" aria-label={person.name}>
    <PersonName id={person.userId} entry={person} label={person.name} defer>
      <span className="og-orgchart-focus-head">
        <Avatar entry={{ kind: "person", id: person.userId, name: person.name, picture: person.picture }} size={56}/>
        <span className="og-orgchart-focus-info">
          <span className="og-orgchart-focus-name">
            <bdi>{person.name}</bdi>
            {person.isDepartmentHead && <span className="og-dept-badge primary">{t("organization.orgchart.headBadge")}</span>}
          </span>
          {person.title && <span className="og-orgchart-title">{person.title}</span>}
          {person.email && <span className="og-reading">{person.email}</span>}
        </span>
      </span>
    </PersonName>
    <dl className="og-orgchart-meta">
      {person.primaryDepartment && <div>
        <dt>{t("organization.departments.primaryDepartment")}</dt>
        <dd>{person.primaryDepartment.displayPath ?? person.primaryDepartment.name}</dd>
      </div>}
      {person.secondaryDepartments && person.secondaryDepartments.length > 0 && <div>
        <dt>{t("organization.departments.secondaryDepartments")}</dt>
        <dd>{person.secondaryDepartments.map((d) => d.displayPath ?? d.name).join(", ")}</dd>
      </div>}
      {person.employeeId && <div>
        <dt>{t("organization.departments.employeeId")}</dt>
        <dd><code>{person.employeeId}</code></dd>
      </div>}
      {person.costCenter && <div>
        <dt>{t("organization.departments.costCenter")}</dt>
        <dd><code>{person.costCenter}</code></dd>
      </div>}
      <div>
        <dt>{t("organization.orgchart.directReports")}</dt>
        <dd>{t("organization.orgchart.reportsCount", { count: person.directReportCount })}</dd>
      </div>
    </dl>
  </article>;
}

function OrgPersonTile({ person, onFocus, compact = false }: { person: OrgChartPerson; onFocus: (userId: string) => void; compact?: boolean }) {
  const t = useT();
  return <div className={`og-orgchart-tile${compact ? " compact" : ""}`}>
    <PersonName id={person.userId} entry={person} label={person.name} defer>
      <span className="og-orgchart-tile-head">
        <Avatar entry={{ kind: "person", id: person.userId, name: person.name, picture: person.picture }} size={36}/>
        <span className="og-orgchart-tile-body">
          <span className="og-orgchart-tile-name">
            <bdi>{person.name}</bdi>
            {person.isDepartmentHead && <span className="og-dept-badge primary">{t("organization.orgchart.headBadge")}</span>}
          </span>
          {person.title && <span className="og-reading">{person.title}</span>}
          {person.primaryDepartment?.displayPath && <span className="og-reading">{person.primaryDepartment.displayPath}</span>}
        </span>
      </span>
    </PersonName>
    <div className="og-orgchart-tile-foot">
      <span className="og-hint">{t("organization.orgchart.reportsCount", { count: person.directReportCount })}</span>
      <button type="button" className="ad-button" onClick={() => onFocus(person.userId)}>
        {t("organization.orgchart.viewReports")}
      </button>
    </div>
  </div>;
}
