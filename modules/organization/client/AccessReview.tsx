import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { Avatar } from "@open-workspace/client-core/AccountMenu";
import { Tabs } from "@open-workspace/client-core/ui/Tabs";
import { AccessSource, EffectiveRow, Publications, ResourceLabel } from "./AccessDetails";
import { reviewResources } from "./reviewResources";
import { MemberPolicies } from "./MemberPolicies";
import { useEffect, useId, useMemo, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Contact, Download, File, Globe, Search, ShieldCheck, Users } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  accessReviewSubjectKinds,
  type AccessReviewByPersonResult,
  type AccessReviewBySubjectResult,
  type AccessReviewExportResult,
  type AccessReviewResource,
  type AccessReviewGrant,
  type AccessReviewSubjectKind,
} from "@open-workspace/core/access-review";
import { adminPrivilegeIds, type AdminMeResult, type AdminRole } from "@open-workspace/core/admin-roles";
import type { Department } from "@open-workspace/core/departments";
import type { OrganizationRole } from "@open-workspace/core/org-roles";
import { workspaceRoles, type Group, type Member } from "@open-workspace/core/organization";
import { capability, Failure, Heading, useAnswer, useRefusal, useRoleName } from "./shared";

function triggerDownload(filename: string, mediaType: string, content: string) {
  const blob = new Blob([content], { type: mediaType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Admin › Security › Access review (BP57 Step D; Part A.3.5; ROL-BP-AT-06):
 * - Review by person: every resource across every app one person can reach (direct, nested group,
 *   department group, dynamic group, functional organization role, target audience, workspace members,
 *   and scoped admin roles) with exact explanation chains.
 * - Review by group, organization role, department, or admin role: every resource grant and every
 *   active person who gains access through that subject.
 * - Export as OWASP formula-neutralized CSV or structured JSON for compliance audits.
 */
export default function AccessReview({ route = "" }: AdminPageProps) {
  const [kind, encoded] = route.split("/");
  let target = "";
  if (encoded) {
    try { target = decodeURIComponent(encoded); } catch { /* Open the empty review form for an invalid bookmark. */ }
  }
  return <Review key={route} group={kind === "group" ? target : ""} person={kind === "person" ? target : ""}/>;
}

function Review({ group, person }: { group: string; person: string }) {
  const [unrestricted, setUnrestricted] = useState(false);
  const t = useT();
  const refusal = useRefusal();

  const types = useId();
  const roleName = useRoleName();
  const members = useAnswer<Member[]>("organization.member.list");
  const groups = useAnswer<Group[]>("organization.group.list");
  const orgRoles = useAnswer<{ roles: OrganizationRole[] }>("organization.role.list");
  const departments = useAnswer<{ departments: Department[] }>("organization.department.list");
  const [adminRoleList, setAdminRoleList] = useState<AdminRole[]>([]);
  useEffect(() => {
    let active = true;
    void capability<AdminMeResult>("admin.me")
      .then((me) => {
        if (!active) return;
        setUnrestricted(me.isUnrestrictedAdmin);
        if (
          !me.isUnrestrictedAdmin
          && !me.privileges.includes(adminPrivilegeIds.adminRolesManage)
          && !me.privileges.includes(adminPrivilegeIds.auditRead)
          && !me.privileges.includes(adminPrivilegeIds.authorizationReviewRead)
        ) return;
        return capability<{ roles: AdminRole[] }>("admin.role.list").then((res) => {
          if (active) setAdminRoleList(res.roles ?? []);
        });
      })
      .catch(() => {
        if (active) setAdminRoleList([]);
      });
    return () => { active = false; };
  }, []);

  const [tab, setTab] = useState<"person" | "subject" | "resource">(group ? "subject" : "person");
  const [selectedUserId, setSelectedUserId] = useState(person);
  const [resourceKindFilter, setResourceKindFilter] = useState("");
  const [personResult, setPersonResult] = useState<AccessReviewByPersonResult | undefined>();

  const [subjectKind, setSubjectKind] = useState<AccessReviewSubjectKind>(group ? "group" : "organization.role");
  const [selectedSubjectId, setSelectedSubjectId] = useState(group);
  const [subjectResult, setSubjectResult] = useState<AccessReviewBySubjectResult | undefined>();

  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [failure, setFailure] = useState("");

  const activeMembers = useMemo(
    () => (members.answer ?? []).filter((m) => m.state === "active"),
    [members.answer],
  );
  const activeDepartments = useMemo(
    () => (departments.answer?.departments ?? []).filter((d) => d.state === "active"),
    [departments.answer],
  );
  const departmentLabels = useMemo(
    () => new Map((departments.answer?.departments ?? []).map((d) => [d.id, d.displayPath ?? d.name])),
    [departments.answer],
  );

  const subjectLabel = (kind: AccessReviewSubjectKind) => t(
    kind === "group" ? "organization.accessReview.kind.group"
      : kind === "organization.role" ? "organization.accessReview.kind.orgRole"
      : kind === "department" ? "organization.accessReview.kind.department"
      : "organization.accessReview.kind.adminRole",
  );
  const subjectOptions = useMemo(() => {
    if (subjectKind === "group") {
      return (groups.answer ?? []).map((g) => ({
        id: g.id,
        label: g.kind === "dynamic" ? `${g.name} (${t("organization.groups.dynamicBadge")})` : g.kind === "department" ? `${g.name} (${t("organization.groups.departmentBadge")})` : g.name,
      }));
    }
    if (subjectKind === "organization.role") {
      return (orgRoles.answer?.roles ?? []).map((r) => ({ id: r.id, label: r.name }));
    }
    if (subjectKind === "department") {
      return activeDepartments.map((d) => ({ id: d.id, label: d.displayPath ?? d.name }));
    }
    return adminRoleList.map((r) => ({ id: r.id, label: r.name }));
  }, [subjectKind, groups.answer, orgRoles.answer, activeDepartments, adminRoleList, t]);

  const runPersonReview = async (offset = 0) => {
    const userId = selectedUserId.trim();
    if (!userId) return;
    setLoading(true);
    setFailure("");
    try {
      const result = await capability<AccessReviewByPersonResult>("authorization.review.byPerson", {
        userId, offset,
        ...(resourceKindFilter.trim() ? { resourceType: resourceKindFilter.trim() } : {}),
      });
      setPersonResult(previous => previous && offset && previous.person.userId === result.person.userId
        ? { ...result, entries: [...previous.entries, ...result.entries] }
        : result);
    } catch (error) {
      setPersonResult(undefined);
      setFailure(refusal(error));
    } finally {
      setLoading(false);
    }
  };

  const runSubjectReview = async () => {
    const subjectId = selectedSubjectId.trim();
    if (!subjectId) return;
    setLoading(true);
    setFailure("");
    try {
      const result = await capability<AccessReviewBySubjectResult>("authorization.review.bySubject", {
        subjectKind,
        subjectId,
      });
      setSubjectResult(result);
    } catch (error) {
      setSubjectResult(undefined);
      setFailure(refusal(error));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (person) void runPersonReview();
    else if (group) void runSubjectReview();
  }, [person, group]);

  const runExport = async (format: "csv" | "json") => {
    setExporting(true);
    setFailure("");
    try {
      const input = tab === "person"
        ? { mode: "by_person" as const, userId: selectedUserId.trim(), ...(resourceKindFilter.trim() ? { resourceType: resourceKindFilter.trim() } : {}), format }
        : { mode: "by_subject" as const, subjectKind, subjectId: selectedSubjectId.trim(), format };
      const exported = await capability<AccessReviewExportResult>("authorization.review.export", input);
      triggerDownload(exported.filename, exported.mediaType, exported.content);
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setExporting(false);
    }
  };

  const [resource, setResource] = useState({ type: "", id: "" });
  const inspectResource = (target: AccessReviewResource) => {
    setResource({ type: target.type, id: target.id });
    setTab("resource");
    setFailure("");
  };
  const canExport = tab === "person" ? Boolean(selectedUserId.trim()) : tab === "subject" && Boolean(selectedSubjectId.trim());

  const personRole = workspaceRoles.find(role => role === personResult?.person.workspaceRole);
  const showDepartments = activeDepartments.length > 0 || subjectResult?.people.some(person => person.departmentPath);
  return <>
    <Heading title={t("organization.accessReview.title")} lead={t("organization.accessReview.lead")}>
      {canExport && <>
        <button type="button" className="ad-button" disabled={exporting || loading} onClick={() => void runExport("csv")}>
          <Download size={16}/>{t("organization.accessReview.exportCsv")}
        </button>
        <button type="button" className="ad-button" disabled={exporting || loading} onClick={() => void runExport("json")}>
          <Download size={16}/>{t("organization.accessReview.exportJson")}
        </button>
      </>}
    </Heading>

    <Tabs className="og-review-tabs" aria-label={t("organization.accessReview.dimensions")} value={tab}
      onValueChange={value => {
        if (value === "person" || value === "resource" || value === "subject") {
          setTab(value);
          setFailure("");
        }
      }}
      items={[
        { value: "person", label: <><Contact size={18}/>{t("organization.accessReview.tabPerson")}</> },
        { value: "subject", label: <>
          <Users size={18}/>
          <span className="og-subject-full">{t("organization.accessReview.tabSubject")}</span>
          <span className="og-subject-short">{t("organization.accessReview.shortSubject")}</span>
        </> },
        { value: "resource", label: <><File size={18}/>{t("organization.accessReview.byResource")}</> },
      ]}/>
    <datalist id={types}>
      {reviewResources.map(({ type, label }) => <option key={type} value={type}>{t(label)}</option>)}
    </datalist>
    <Failure text={failure}/>

    {tab === "resource" && <ResourceReview initial={resource} types={types}/>}
    {tab === "person" && (
      <section className="og-card og-review-controls">
        <form className="og-orgchart-controls" onSubmit={e => { e.preventDefault(); void runPersonReview(); }}>
          <label className="og-orgchart-filter">
            {t("organization.accessReview.selectPerson")}
            <SelectControl
              className="ad-input"
              aria-label={t("organization.accessReview.selectPerson")}
              disabled={loading}
              value={selectedUserId}
              onChange={(e) => { setSelectedUserId(e.target.value); setPersonResult(undefined); }}
            >
              <option value="">{t("organization.accessReview.choosePerson")}</option>
              {activeMembers.map((member) => (
                <option key={member.userId} value={member.userId}>
                  {member.name}{member.email ? ` (${member.email})` : ""}
                </option>
              ))}
            </SelectControl>
          </label>
          <label className="og-orgchart-filter">
            {t("organization.accessReview.filterResourceType")}
            <input
              className="ad-input"
              list={types}
              value={resourceKindFilter}
              placeholder={t("organization.accessReview.filterResourceTypePlaceholder")}
              disabled={loading}
              onChange={(e) => { setResourceKindFilter(e.target.value); setPersonResult(undefined); }}
            />
          </label>
          <div className="og-review-run">
            <button
              type="submit"
              className="ad-button primary"
              disabled={loading || !selectedUserId.trim()}
            >
              <Search size={16}/>{t("organization.accessReview.inspect")}
            </button>
          </div>
        </form>
      </section>
    )}

    {tab === "subject" && (
      <section className="og-card og-review-controls">
        <form className="og-orgchart-controls" onSubmit={e => { e.preventDefault(); void runSubjectReview(); }}>
          <label className="og-orgchart-filter">
            {t("organization.accessReview.subjectKind")}
            <SelectControl
              className="ad-input"
              aria-label={t("organization.accessReview.subjectKind")}
              value={subjectKind}
              onChange={(e) => {
                setSubjectKind(e.target.value as AccessReviewSubjectKind);
                setSelectedSubjectId("");
                setSubjectResult(undefined);
              }}
            >
              {accessReviewSubjectKinds.filter(kind => kind !== "department" || activeDepartments.length > 0).map((kind) => (
                <option key={kind} value={kind}>
                  {subjectLabel(kind)}
                </option>
              ))}
            </SelectControl>
          </label>
          <label className="og-orgchart-filter">
            {t("organization.accessReview.selectSubject")}
            <SelectControl
              className="ad-input"
              aria-label={t("organization.accessReview.selectSubject")}
              value={selectedSubjectId}
              onChange={(e) => { setSelectedSubjectId(e.target.value); setSubjectResult(undefined); }}
            >
              <option value="">{t("organization.accessReview.chooseSubject")}</option>
              {subjectOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>{opt.label}</option>
              ))}
            </SelectControl>
          </label>
          <div className="og-review-run">
            <button
              type="submit"
              className="ad-button primary"
              disabled={loading || !selectedSubjectId.trim()}
            >
              <Search size={16}/>{t("organization.accessReview.inspect")}
            </button>
          </div>
        </form>
      </section>
    )}

    {loading && <p className="ad-message" role="status">{t("organization.loading")}</p>}

    {tab === "person" && personResult && !loading && (
      <div className="og-review-results">
        <div className="og-review-summary">
          <div className="og-review-item">
            <Avatar size={40} user={{ id: personResult.person.userId, name: personResult.person.name,
              picture: activeMembers.find(member => member.userId === personResult.person.userId)?.picture }}/>
            <div>
              <div className="og-review-title">
                <strong>{personResult.person.name}</strong>
                {personRole && <span className="og-dept-badge">{roleName(personRole)}</span>}
              </div>
              <span className="ad-hint">{[personResult.person.email, personResult.person.primaryDepartmentPath].filter(Boolean).join(" · ")}</span>
              {unrestricted && personRole !== "guest" && <a className="og-link" href={`#/admin/p/console.roles/person/${encodeURIComponent(personResult.person.userId)}`}>{t("organization.grants.title")}</a>}
            </div>
          </div>
          <div className="og-review-totals">
            <span><File size={16}/>{t("organization.accessReview.resourceCount", { count: personResult.totalResources })}</span>
            <span><ShieldCheck size={16}/>{t("organization.accessReview.adminRoleCount", { count: personResult.adminRoles.length })}</span>
            <span><Globe size={16}/>{t("organization.accessReview.links")} ({personResult.publications?.length ?? 0})</span>
          </div>
        </div>

        <section className="og-section">
          <h2>{t("organization.accessReview.resourcesHeading")}</h2>
          {personResult.entries.length === 0 ? (
            <p className="ad-message">{t("organization.accessReview.noResources")}</p>
          ) : (
            <div className="og-table-wrap">
              <table className="ad-table og-table og-effective" aria-label={t("organization.accessReview.resourcesHeading")}>
                <thead><tr>
                  <th>{t("organization.accessReview.resource")}</th>
                  <th>{t("organization.accessReview.finalRole")}</th>
                  <th>{t("organization.accessReview.explanation")}</th>
                </tr></thead>
                <tbody>
                  {personResult.entries.map(entry => (
                    <EffectiveRow key={`${entry.resource.type}:${entry.resource.id}`} decision={entry} role={entry.role}
                      appRoles={entry.appRoles} item={<ResourceLabel resource={entry.resource} name={entry.name} inspect={inspectResource}/>}>
                      {entry.sources.map((source, index) => <AccessSource key={index} source={source}/>)}
                    </EffectiveRow>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {personResult.entries.length < personResult.totalResources &&
            <button className="ad-button" type="button" onClick={() => void runPersonReview(personResult.entries.length)}>
              {t("organization.accessReview.more", { count: personResult.entries.length, total: personResult.totalResources })}
            </button>}
        </section>
        <Publications links={personResult.publications ?? []} inspect={inspectResource}/>
        {unrestricted && <MemberPolicies key={personResult.person.userId} userId={personResult.person.userId}/>}
        {personResult.adminRoles.length > 0 && (
          <section className="og-section">
            <h2><ShieldCheck size={18}/>{" "}{t("organization.accessReview.adminRolesHeading")}</h2>
            <div className="og-table-wrap">
              <table className="ad-table og-table">
                <thead>
                  <tr>
                    <th>{t("organization.accessReview.colAdminRole")}</th>
                    <th>{t("organization.accessReview.scope")}</th>
                    <th>{t("organization.accessReview.explanation")}</th>
                  </tr>
                </thead>
                <tbody>
                  {personResult.adminRoles.map((role, idx) => (
                    <tr key={`${role.roleId}-${idx}`}>
                      <td><strong>{role.roleName}</strong></td>
                      <td>
                        <span className="og-dept-badge">
                          {role.scopeKind === "organization"
                            ? t("organization.adminroles.entireOrg")
                            : role.scopes.map((s) => departmentLabels.get(s.departmentId) ?? s.departmentId).join(", ") || t("organization.adminroles.specificDepartment")}
                        </span>
                      </td>
                      <td>{role.explanation}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

      </div>
    )}

    {tab === "subject" && subjectResult && !loading && (
      <div className="og-review-results">
        <div className="og-review-summary">
          <div className="og-review-item">
            <span className="og-resource-icon"><Users size={20}/></span>
            <div>
              <div className="og-review-title">
                <strong>{subjectResult.subject.name}</strong>
                <span className="og-dept-badge">{subjectResult.subject.kind === "group"
                  ? t("organization.accessReview.via.group") : subjectLabel(subjectResult.subject.kind)}</span>
              </div>
              {subjectResult.subject.detail && <span className="ad-hint">{subjectResult.subject.detail}</span>}
            </div>
          </div>
          <div className="og-review-totals">
            <span><File size={16}/>{t("organization.accessReview.grantCount", { count: subjectResult.totalGrants })}</span>
            <span><Users size={16}/>{t("organization.accessReview.peopleCount", { count: subjectResult.totalPeople })}</span>
          </div>
        </div>

        <section className="og-section">
          <h2>{t("organization.accessReview.grantsHeading")}</h2>
          {subjectResult.grants.length === 0 ? (
            <p className="ad-message">{t("organization.accessReview.noGrants")}</p>
          ) : (
            <div className="og-table-wrap">
              <table className="ad-table ad-records og-table og-subject-table" aria-label={t("organization.accessReview.grantsHeading")}>
                <thead>
                  <tr>
                    <th>{t("organization.accessReview.resource")}</th>
                    <th>{t("organization.accessReview.colRole")}</th>
                  </tr>
                </thead>
                <tbody>
                  {subjectResult.grants.map((grant, idx) => (
                    <tr key={`${grant.resource.type}:${grant.resource.id}:${idx}`}>
                      <td><ResourceLabel resource={grant.resource} inspect={inspectResource}/></td>
                      <td data-label={t("organization.accessReview.colRole")}>
                        <div className="og-chip-list">
                          <span className="og-dept-badge primary">{t(`workspace.share.role.${grant.role}`)}</span>
                          {grant.appRoles.filter(role => role !== grant.role).map((ar) => (
                            <span key={ar} className="og-dept-badge">{ar}</span>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="og-section">
          <h2>{t("organization.accessReview.peopleHeading")}</h2>
          {subjectResult.people.length === 0 ? (
            <p className="ad-message">{t("organization.accessReview.noPeople")}</p>
          ) : (
            <div className="og-table-wrap">
              <table className="ad-table ad-records og-table og-subject-table" aria-label={t("organization.accessReview.peopleHeading")}>
                <thead>
                  <tr>
                    <th>{t("organization.name")}</th>
                    {showDepartments && <th>{t("organization.orgRoles.department")}</th>}
                    <th>{t("organization.accessReview.explanation")}</th>
                  </tr>
                </thead>
                <tbody>
                  {subjectResult.people.map((person) => (
                    <tr key={person.userId}>
                      <td>
                        <div className="og-review-item">
                          <Avatar size={32} user={{ id: person.userId, name: person.name }}/>
                          <div>{person.name}{person.email && <span className="og-reading">{person.email}</span>}</div>
                        </div>
                      </td>
                      {showDepartments && <td data-label={t("organization.orgRoles.department")}>{person.departmentPath ?? "—"}</td>}
                      <td data-label={t("organization.accessReview.explanation")}>{person.explanation}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    )}
  </>;
}

function ResourceReview({ initial, types }: { initial: { type: string; id: string }; types: string }) {
  const t = useT();
  const [type, setType] = useState(initial.type);
  const [id, setId] = useState(initial.id);
  const [query, setQuery] = useState(initial);
  const [revision, setRevision] = useState(0);
  return <section className="og-review-results">
    <form className="og-inline og-resource-query og-review-controls" onSubmit={e => { e.preventDefault(); setQuery({ type: type.trim(), id: id.trim() }); setRevision(r => r + 1); }}>
      <label className="og-field">{t("organization.accessReview.colResourceType")}
        <input className="ad-input" list={types} value={type} required onChange={e => setType(e.target.value)}/>
      </label>
      <label className="og-field">{t("organization.accessReview.colResourceId")}
        <input className="ad-input" value={id} required onChange={e => setId(e.target.value)}/>
      </label>
      <button type="submit" disabled={!id.trim() || !type.trim()} className="ad-button primary"><Search size={16}/>{t("organization.groups.access")}</button>
    </form>
    {query.type && query.id ? <ResourceGrants key={revision} query={query}/> : <p className="og-hint">{t("organization.accessReview.explicit")}</p>}
  </section>;
}

function ResourceGrants({ query }: { query: { type: string; id: string } }) {
  const t = useT();
  const { answer, failure } = useAnswer<AccessReviewGrant[]>("authorization.review.resource", query);
  if (failure) return <Failure text={failure}/>;
  if (!answer) return <p role="status">{t("organization.loading")}</p>;
  const grants = answer.filter(row => !row.publication);
  const links = answer.flatMap(row => row.publication ? [row.publication] : []);
  type Person = NonNullable<AccessReviewGrant["people"]>[number];
  const people = new Map<string, { person: Person; sources: AccessReviewGrant[] }>();
  for (const row of grants) {
    for (const person of row.people ?? []) {
      const entry = people.get(person.userId);
      if (entry) entry.sources.push(row);
      else people.set(person.userId, { person, sources: [row] });
    }
  }
  function sourceLabel(row: AccessReviewGrant) {
    if (row.kind === "owner") return t("organization.accessReview.owner");
    if (row.kind === "creator") return t("organization.accessReview.via.creator");
    if (row.kind === "members") return t("organization.accessReview.via.members");
    if (row.kind === "organization") return t("organization.accessReview.via.organization");
    if (row.kind === "parent") return t("organization.accessReview.via.parent") + " · " + row.name;
    if (["membership", "participant", "assignment", "approver", "respondent"].includes(row.kind)) {
      return t(`organization.accessReview.via.${row.kind}`);
    }
    if (row.kind === "user") return t(row.inheritedFrom ? "organization.accessReview.individual" : "organization.accessReview.via.direct");
    if (row.kind === "container") return t("organization.accessReview.via.container") + " · " + row.name;
    if (row.kind === "group") return t("organization.accessReview.via.group") + " · " + row.name;
    return row.name || row.id;
  }
  const name = grants.find(row => row.resourceName)?.resourceName;
  const resourceType = reviewResources.find(entry => entry.type === query.type);
  const label = resourceType ? t(resourceType.label) : query.type;
  return <div className="og-section">
    <h2>{name ?? label}</h2>
    <p className="ad-hint">{name && <>{label} · </>}{query.id}</p>
    {people.size > 0 ? <div className="og-table-wrap">
      <table className="ad-table og-table og-effective" aria-label={t("organization.accessReview.peopleHeading")}>
        <thead><tr>
          <th>{t("organization.accessReview.selectPerson")}</th>
          <th>{t("organization.accessReview.finalRole")}</th>
          <th>{t("organization.accessReview.explanation")}</th>
        </tr></thead>
        <tbody>{[...people.values()].sort((a, b) => a.person.name.localeCompare(b.person.name)).map(({ person, sources }) =>
          <EffectiveRow key={person.userId} role={person.role} decision={person}
            item={<div className="og-review-item">
              <Avatar user={{ id: person.userId, name: person.name }} size={32}/>
              <a className="og-link" href={`#/admin/p/organization.accessReview/person/${encodeURIComponent(person.userId)}`}>{person.name}</a>
            </div>}>
            {sources.map((source, index) =>
              <li key={index}>
                {sourceLabel(source)}{source.kind !== "owner" && <> · {t(`workspace.share.role.${source.role}`)}</>}
                {source.inheritedFrom && <small>{t("organization.accessReview.inherited")} · {source.path?.join(" → ") ?? source.inheritedFrom.name}</small>}
              </li>)}
          </EffectiveRow>)}</tbody>
      </table>
    </div> : <p>{t("organization.accessReview.noPeople")}</p>}
    <Publications links={links}/>
    {grants.length > 0 && <section className="og-source-list">
      <h2>{t("organization.accessReview.sources")}</h2>
      {grants.map((row, index) => <details key={index}>
        <summary>{sourceLabel(row)}{row.kind === "user" && ` · ${row.name}`}{row.inheritedFrom && ` · ${row.inheritedFrom.name}`}{row.kind !== "owner" && <> · {t(`workspace.share.role.${row.role}`)}</>} {row.people && `(${row.people.length})`}</summary>
        <div className="og-chip-list">{row.people?.map(person => <a key={person.userId} className="og-dept-badge"
          href={`#/admin/p/organization.accessReview/person/${encodeURIComponent(person.userId)}`}>{person.name}</a>)}</div>
      </details>)}
    </section>}
  </div>;
}
