import { useEffect, useMemo, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Download, Search, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  accessReviewSubjectKinds,
  type AccessReviewByPersonResult,
  type AccessReviewBySubjectResult,
  type AccessReviewExportResult,
  type AccessReviewResource,
  type AccessReviewSubjectKind,
} from "@open-workspace/core/access-review";
import { adminPrivilegeIds, type AdminMeResult, type AdminRole } from "@open-workspace/core/admin-roles";
import type { Department } from "@open-workspace/core/departments";
import type { OrganizationRole } from "@open-workspace/core/org-roles";
import type { Group, Member } from "@open-workspace/core/organization";
import { capability, Failure, Heading, useAnswer, useRefusal } from "./shared";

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

/** A resource by its id. Of a part, such as a protected range, its name and the file it is inside, which is what its id stands for. */
function ResourceId({ resource }: { resource: AccessReviewResource }) {
  const t = useT();
  if (!resource.part) return <code className="ad-code">{resource.id}</code>;
  const { name, parent } = resource.part;
  return <>{name || t("organization.accessReview.unnamedPart")}<br />{t("organization.accessReview.partInside")} <code className="ad-code">{parent.type} {parent.id}</code></>;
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
export default function AccessReview() {
  const t = useT();
  const refusal = useRefusal();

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

  const [tab, setTab] = useState<"person" | "subject">("person");
  const [selectedUserId, setSelectedUserId] = useState("");
  const [resourceKindFilter, setResourceKindFilter] = useState("");
  const [personResult, setPersonResult] = useState<AccessReviewByPersonResult | undefined>();

  const [subjectKind, setSubjectKind] = useState<AccessReviewSubjectKind>("organization.role");
  const [selectedSubjectId, setSelectedSubjectId] = useState("");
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

  const runPersonReview = async () => {
    const userId = selectedUserId.trim();
    if (!userId) return;
    setLoading(true);
    setFailure("");
    try {
      const result = await capability<AccessReviewByPersonResult>("authorization.review.byPerson", {
        userId,
        ...(resourceKindFilter.trim() ? { resourceType: resourceKindFilter.trim() } : {}),
      });
      setPersonResult(result);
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

  const canExport = tab === "person" ? Boolean(selectedUserId.trim()) : Boolean(selectedSubjectId.trim());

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

    <div className="og-inline" role="tablist" aria-label={t("organization.accessReview.dimensions")}>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "person"}
        className={`ad-button ${tab === "person" ? "primary" : ""}`}
        onClick={() => { setTab("person"); setFailure(""); }}
      >
        {t("organization.accessReview.tabPerson")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "subject"}
        className={`ad-button ${tab === "subject" ? "primary" : ""}`}
        onClick={() => { setTab("subject"); setFailure(""); }}
      >
        {t("organization.accessReview.tabSubject")}
      </button>
    </div>

    <Failure text={failure}/>

    {tab === "person" && (
      <section className="og-card og-review-controls">
        <div className="og-orgchart-controls">
          <label className="og-orgchart-filter">
            {t("organization.accessReview.selectPerson")}
            <SelectControl
              className="ad-input"
              aria-label={t("organization.accessReview.selectPerson")}
              value={selectedUserId}
              onChange={(e) => setSelectedUserId(e.target.value)}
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
              value={resourceKindFilter}
              placeholder={t("organization.accessReview.filterResourceTypePlaceholder")}
              onChange={(e) => setResourceKindFilter(e.target.value)}
            />
          </label>
          <div className="og-review-run">
            <button
              type="button"
              className="ad-button primary"
              disabled={loading || !selectedUserId.trim()}
              onClick={() => void runPersonReview()}
            >
              <Search size={16}/>{t("organization.accessReview.inspect")}
            </button>
          </div>
        </div>
      </section>
    )}

    {tab === "subject" && (
      <section className="og-card og-review-controls">
        <div className="og-orgchart-controls">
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
              {accessReviewSubjectKinds.map((kind) => (
                <option key={kind} value={kind}>
                  {t(
                    kind === "group" ? "organization.accessReview.kind.group"
                      : kind === "organization.role" ? "organization.accessReview.kind.orgRole"
                      : kind === "department" ? "organization.accessReview.kind.department"
                      : "organization.accessReview.kind.adminRole",
                  )}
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
              onChange={(e) => setSelectedSubjectId(e.target.value)}
            >
              <option value="">{t("organization.accessReview.chooseSubject")}</option>
              {subjectOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>{opt.label}</option>
              ))}
            </SelectControl>
          </label>
          <div className="og-review-run">
            <button
              type="button"
              className="ad-button primary"
              disabled={loading || !selectedSubjectId.trim()}
              onClick={() => void runSubjectReview()}
            >
              <Search size={16}/>{t("organization.accessReview.inspect")}
            </button>
          </div>
        </div>
      </section>
    )}

    {loading && <p className="ad-message" role="status">{t("organization.loading")}</p>}

    {tab === "person" && personResult && !loading && (
      <div className="og-section">
        <div className="og-seat-summary">
          <div className="og-seat-bar-head">
            <strong>{personResult.person.name}{personResult.person.email ? ` (${personResult.person.email})` : ""}</strong>
            <span className="og-dept-badge primary">{personResult.person.workspaceRole}</span>
          </div>
          <div className="og-seat-stats">
            {personResult.person.primaryDepartmentPath && (
              <span>{t("organization.orgRoles.department")}: {personResult.person.primaryDepartmentPath}</span>
            )}
            <span>{t("organization.accessReview.resourceCount", { count: personResult.totalResources })}</span>
            <span>{t("organization.accessReview.adminRoleCount", { count: personResult.adminRoles.length })}</span>
          </div>
        </div>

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

        <section className="og-section">
          <h2>{t("organization.accessReview.resourcesHeading")}</h2>
          {personResult.entries.length === 0 ? (
            <p className="ad-message">{t("organization.accessReview.noResources")}</p>
          ) : (
            <div className="og-table-wrap">
              <table className="ad-table og-table" aria-label={t("organization.accessReview.resourcesHeading")}>
                <thead>
                  <tr>
                    <th>{t("organization.accessReview.colResourceType")}</th>
                    <th>{t("organization.accessReview.colResourceId")}</th>
                    <th>{t("organization.accessReview.colRole")}</th>
                    <th>{t("organization.accessReview.explanation")}</th>
                  </tr>
                </thead>
                <tbody>
                  {personResult.entries.map((entry) => (
                    <tr key={`${entry.resource.type}:${entry.resource.id}`}>
                      <td><code className="ad-code">{entry.resource.type}</code></td>
                      <td><ResourceId resource={entry.resource} /></td>
                      <td>
                        <div className="og-chip-list">
                          <span className="og-dept-badge primary">{entry.role}</span>
                          {entry.appRoles.map((ar) => (
                            <span key={ar} className="og-dept-badge">{ar}</span>
                          ))}
                        </div>
                      </td>
                      <td>
                        <ul className="og-review-reasons">
                          {entry.sources.map((src, idx) => (
                            <li key={idx}>
                              <span className="og-dept-badge">{src.via}</span>{" "}
                              {src.explanation}
                            </li>
                          ))}
                        </ul>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    )}

    {tab === "subject" && subjectResult && !loading && (
      <div className="og-section">
        <div className="og-seat-summary">
          <div className="og-seat-bar-head">
            <strong>{subjectResult.subject.name}</strong>
            <span className="og-dept-badge primary">{subjectResult.subject.kind}</span>
          </div>
          <div className="og-seat-stats">
            {subjectResult.subject.detail && <span><code className="ad-code">{subjectResult.subject.detail}</code></span>}
            <span>{t("organization.accessReview.grantCount", { count: subjectResult.totalGrants })}</span>
            <span>{t("organization.accessReview.peopleCount", { count: subjectResult.totalPeople })}</span>
          </div>
        </div>

        <section className="og-section">
          <h2>{t("organization.accessReview.grantsHeading")}</h2>
          {subjectResult.grants.length === 0 ? (
            <p className="ad-message">{t("organization.accessReview.noGrants")}</p>
          ) : (
            <div className="og-table-wrap">
              <table className="ad-table og-table" aria-label={t("organization.accessReview.grantsHeading")}>
                <thead>
                  <tr>
                    <th>{t("organization.accessReview.colResourceType")}</th>
                    <th>{t("organization.accessReview.colResourceId")}</th>
                    <th>{t("organization.accessReview.colRole")}</th>
                  </tr>
                </thead>
                <tbody>
                  {subjectResult.grants.map((grant, idx) => (
                    <tr key={`${grant.resource.type}:${grant.resource.id}:${idx}`}>
                      <td><code className="ad-code">{grant.resource.type}</code></td>
                      <td><ResourceId resource={grant.resource} /></td>
                      <td>
                        <div className="og-chip-list">
                          <span className="og-dept-badge primary">{grant.role}</span>
                          {grant.appRoles.map((ar) => (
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
              <table className="ad-table og-table" aria-label={t("organization.accessReview.peopleHeading")}>
                <thead>
                  <tr>
                    <th>{t("organization.name")}</th>
                    <th>{t("organization.email")}</th>
                    <th>{t("organization.orgRoles.department")}</th>
                    <th>{t("organization.accessReview.explanation")}</th>
                  </tr>
                </thead>
                <tbody>
                  {subjectResult.people.map((person) => (
                    <tr key={person.userId}>
                      <td>{person.name}</td>
                      <td>{person.email ?? "—"}</td>
                      <td>{person.departmentPath ?? "—"}</td>
                      <td>{person.explanation}</td>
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
