import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { displayMoney } from "@open-workspace/client-core/localization";
import { useEffect, useMemo, useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { provideAdminSurface } from "@open-workspace/client-core/surface";
import { Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Pencil, Plus, Search, Trash2, Upload } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { adminPrivilegeIds } from "@open-workspace/core/admin-roles";
import { departmentCapabilities, type Department } from "@open-workspace/core/departments";
import {
  ORG_ROLE_REASON_MAX,
  orgRoleCapabilities,
  type ApprovalLimit,
  type OrgRoleCsvImportResult,
  type OrganizationRole,
  type OrganizationRoleConflict,
  type OrganizationRoleHolder,
  type OrganizationRoleScope,
  type ResolvedRoleHolders,
} from "@open-workspace/core/org-roles";
import type { Member } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, Heading, useAnswer, useReader, useRefusal } from "./shared";

/**
 * Directory › Organization roles (BP57 Step B; ROL-BP-005 to ROL-BP-007):
 * Functional organization role definitions with optional DoA approval limits, department/root
 * holders with Workday-style inheritance, interactive resolution preview, Separation of Duties
 * (SoD) conflict rules, and CSV dry-run/apply bulk import.
 */
export default function OrgRoles({ roleAssignments }: AdminPageProps) {
  const t = useT();
  const reader = useReader(adminPrivilegeIds.organizationRolesManage);
  const refusal = useRefusal();
  const roles = useAnswer<{ roles: OrganizationRole[] }>(orgRoleCapabilities.list.id, {});
  const holders = useAnswer<{ holders: OrganizationRoleHolder[] }>(orgRoleCapabilities.holderList.id, {});
  const conflicts = useAnswer<{ conflicts: OrganizationRoleConflict[] }>(orgRoleCapabilities.conflictList.id, {});
  const members = useAnswer<Member[]>("organization.member.list");
  const departments = useAnswer<{ departments: Department[] }>(departmentCapabilities.list.id, {});

  const [creatingRole, setCreatingRole] = useState(false);
  const [editingRole, setEditingRole] = useState<OrganizationRole>();
  const [deletingRole, setDeletingRole] = useState<OrganizationRole>();
  const [assigningHolder, setAssigningHolder] = useState(false);
  const [removingHolder, setRemovingHolder] = useState<OrganizationRoleHolder>();
  const [addingConflict, setAddingConflict] = useState(false);
  const [removingConflict, setRemovingConflict] = useState<OrganizationRoleConflict>();
  const [importingCsv, setImportingCsv] = useState(false);
  const [actionError, setActionError] = useState("");

  // Resolution tester state
  const [resolveRoleId, setResolveRoleId] = useState("");
  const [resolveDeptId, setResolveDeptId] = useState("");
  const [resolved, setResolved] = useState<ResolvedRoleHolders>();
  const [resolveError, setResolveError] = useState("");
  const [resolving, setResolving] = useState(false);

  const orgRolesHref = "#/admin/p/organization.orgRoles";
  useEffect(() => provideAdminSurface({
    app: "admin",
    page: orgRolesHref.slice("#/admin/p/".length),
    ...(editingRole ? { selectedRoleId: editingRole.id } : resolveRoleId ? { selectedRoleId: resolveRoleId } : {}),
    ...(resolveDeptId ? { selectedDepartmentId: resolveDeptId } : {}),
  }, orgRolesHref, "editor"), [editingRole, resolveRoleId, resolveDeptId]);

  const canManage = reader.administers
    || Boolean(roleAssignments?.some((a) => a.effectivePrivileges?.includes(adminPrivilegeIds.organizationRolesManage)));

  const roleList = useMemo(() => roles.answer?.roles ?? [], [roles.answer]);
  const activeMembers = useMemo(
    () => (members.answer ?? []).filter((m) => m.state === "active" && m.role !== "guest"),
    [members.answer],
  );
  const activeDepartments = useMemo(
    () => (departments.answer?.departments ?? []).filter((d) => d.state === "active"),
    [departments.answer],
  );

  const reloadAll = () => {
    roles.reload();
    holders.reload();
    conflicts.reload();
  };

  const formatLimit = (limit?: ApprovalLimit) => limit ? displayMoney(limit.amount, limit.currency) : "—";

  const runResolve = async () => {
    const targetRoleId = resolveRoleId || roleList[0]?.id;
    if (!targetRoleId) return;
    setResolving(true);
    setResolveError("");
    try {
      const answer = await capability<ResolvedRoleHolders>(orgRoleCapabilities.resolve.id, {
        roleId: targetRoleId,
        departmentId: resolveDeptId ? resolveDeptId : null,
      });
      setResolved(answer);
    } catch (error) {
      setResolved(undefined);
      setResolveError(refusal(error));
    } finally {
      setResolving(false);
    }
  };

  return <>
    <Heading title={t("organization.orgRoles.title")} lead={t("organization.orgRoles.lead")}>
      {canManage && <>
        <button type="button" className="ad-button" onClick={() => { setActionError(""); setImportingCsv(true); }}>
          <Upload size={16}/>{t("organization.orgRoles.csvImport")}
        </button>
        <button type="button" className="ad-button primary" onClick={() => { setActionError(""); setCreatingRole(true); }}>
          <Plus size={16}/>{t("organization.orgRoles.create")}
        </button>
      </>}
    </Heading>

    <Failure text={roles.failure || actionError}/>

    {/* 1. Organization Roles Table */}
    <section className="og-section" aria-label={t("organization.orgRoles.definitionsTitle")}>
      <h2>{t("organization.orgRoles.definitionsTitle")}</h2>
      {!roles.answer && !roles.failure && <LoadingBar label={t("organization.loading")}/>}
      {roles.answer && (roleList.length === 0
        ? <p className="ad-message">{t("organization.orgRoles.none")}</p>
        : <div className="ad-scroll"><table className="ad-table og-table" aria-label={t("organization.orgRoles.definitionsTitle")}>
            <thead><tr>
              <th>{t("organization.name")}</th>
              <th>{t("organization.description")}</th>
              <th>{t("organization.orgRoles.approvalLimit")}</th>
              <th>{t("organization.orgRoles.holdersCount")}</th>
              {canManage && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
            </tr></thead>
            <tbody>{roleList.map((role) => <tr key={role.id}>
              <td><strong>{role.name}</strong></td>
              <td>{role.description || "—"}</td>
              <td>{formatLimit(role.approvalLimit)}</td>
              <td>{role.holderCount ?? 0}</td>
              {canManage && <td className="og-row-actions">
                <button type="button" className="ad-button" onClick={() => { setActionError(""); setEditingRole(role); }}>
                  <Pencil size={16}/>{t("organization.orgRoles.edit")}
                </button>
                <button type="button" className="ad-button" onClick={() => { setActionError(""); setDeletingRole(role); }}>
                  <Trash2 size={16}/>{t("organization.orgRoles.delete")}
                </button>
              </td>}
            </tr>)}</tbody>
          </table></div>)}
    </section>

    {/* 2. Department Holders & Inheritance */}
    <section className="og-section" aria-label={t("organization.orgRoles.holdersTitle")}>
      <div className="og-dept-subhead">
        <div>
          <h2>{t("organization.orgRoles.holdersTitle")}</h2>
          <p className="ad-lead">{t("organization.orgRoles.holdersLead")}</p>
        </div>
        {canManage && roleList.length > 0 && <button type="button" className="ad-button primary" onClick={() => { setActionError(""); setAssigningHolder(true); }}>
          <Plus size={16}/>{t("organization.orgRoles.assignHolder")}
        </button>}
      </div>
      <Failure text={holders.failure}/>
      {holders.answer && (holders.answer.holders.length === 0
        ? <p className="ad-message">{t("organization.orgRoles.holdersNone")}</p>
        : <div className="ad-scroll"><table className="ad-table og-table" aria-label={t("organization.orgRoles.holdersTitle")}>
            <thead><tr>
              <th>{t("organization.role")}</th>
              <th>{t("organization.orgRoles.holderPerson")}</th>
              <th>{t("organization.orgRoles.department")}</th>
              <th>{t("organization.orgRoles.inheritanceScope")}</th>
              {canManage && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
            </tr></thead>
            <tbody>{holders.answer.holders.map((holder) => <tr key={holder.id}>
              <td><strong>{holder.roleName ?? holder.roleId}</strong></td>
              <td>
                <strong><PersonChip id={holder.userId} name={holder.userName} size={22}/></strong>
                {holder.userEmail && <span className="og-reading">{holder.userEmail}</span>}
              </td>
              <td>
                <span className="og-dept-badge primary">
                  {holder.departmentId === null ? t("organization.orgRoles.rootDefault") : (holder.departmentPath ?? holder.departmentName ?? holder.departmentId)}
                </span>
              </td>
              <td>
                <span className="og-dept-badge">
                  {holder.scope === "department_only" ? t("organization.orgRoles.scopeOnly") : t("organization.orgRoles.scopeAndBelow")}
                </span>
              </td>
              {canManage && <td className="og-row-actions">
                <button type="button" className="ad-button" onClick={() => setRemovingHolder(holder)}>
                  <Trash2 size={16}/>{t("organization.orgRoles.removeHolder")}
                </button>
              </td>}
            </tr>)}</tbody>
          </table></div>)}
    </section>

    {/* 3. Test Resolution Card */}
    {roleList.length > 0 && <section className="og-section" aria-label={t("organization.orgRoles.resolveTitle")}>
      <div className="og-dept-card">
        <div className="og-dept-subhead">
          <div>
            <h2>{t("organization.orgRoles.resolveTitle")}</h2>
            <p className="ad-lead">{t("organization.orgRoles.resolveLead")}</p>
          </div>
        </div>
        <div className="og-attr-grid">
          <label className="og-field">
            {t("organization.role")}
            <SelectControl value={resolveRoleId || roleList[0]?.id || ""} onChange={(e) => setResolveRoleId(e.target.value)}>
              {roleList.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </SelectControl>
          </label>
          <label className="og-field">
            {t("organization.orgRoles.department")}
            <SelectControl value={resolveDeptId} onChange={(e) => setResolveDeptId(e.target.value)}>
              <option value="">{t("organization.orgRoles.rootDefault")}</option>
              {activeDepartments.map((d) => <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>)}
            </SelectControl>
          </label>
        </div>
        <div className="og-csv-actions">
          <button type="button" className="ad-button primary" disabled={resolving} onClick={() => void runResolve()}>
            <Search size={16}/>{t("organization.orgRoles.resolveAction")}
          </button>
        </div>
        <Failure text={resolveError}/>
        {resolved && <div className="og-csv-preview" role="status">
          <p className="og-csv-summary">
            {t("organization.orgRoles.resolveResult", {
              role: resolved.role.name,
              source: t(`organization.orgRoles.source.${resolved.source}`),
              path: resolved.matchedDepartmentPath ?? "/",
            })}
            {resolved.approvalLimit && ` · ${t("organization.orgRoles.approvalLimit")}: ${formatLimit(resolved.approvalLimit)}`}
          </p>
          {resolved.holders.length === 0
            ? <p className="og-hint">{t("organization.orgRoles.resolveNone")}</p>
            : <div className="og-chip-list">
                {resolved.holders.map((h) => <span key={h.assignmentId} className="og-dept-badge primary">
                  {h.name}{h.email ? ` (${h.email})` : ""}
                </span>)}
              </div>}
        </div>}
      </div>
    </section>}

    {/* 4. Separation of Duties (SoD) */}
    <section className="og-section" aria-label={t("organization.orgRoles.sodTitle")}>
      <div className="og-dept-subhead">
        <div>
          <h2>{t("organization.orgRoles.sodTitle")}</h2>
          <p className="ad-lead">{t("organization.orgRoles.sodLead")}</p>
        </div>
        {canManage && roleList.length >= 2 && <button type="button" className="ad-button primary" onClick={() => { setActionError(""); setAddingConflict(true); }}>
          <Plus size={16}/>{t("organization.orgRoles.sodAdd")}
        </button>}
      </div>
      <Failure text={conflicts.failure}/>
      {conflicts.answer && (conflicts.answer.conflicts.length === 0
        ? <p className="ad-message">{t("organization.orgRoles.sodNone")}</p>
        : <div className="ad-scroll"><table className="ad-table og-table" aria-label={t("organization.orgRoles.sodTitle")}>
            <thead><tr>
              <th>{t("organization.orgRoles.sodRoleA")}</th>
              <th>{t("organization.orgRoles.sodRoleB")}</th>
              <th>{t("organization.orgRoles.sodReason")}</th>
              {canManage && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
            </tr></thead>
            <tbody>{conflicts.answer.conflicts.map((conflict) => <tr key={conflict.id}>
              <td><strong>{conflict.roleAName ?? conflict.roleAId}</strong></td>
              <td><strong>{conflict.roleBName ?? conflict.roleBId}</strong></td>
              <td>{conflict.reason || "—"}</td>
              {canManage && <td className="og-row-actions">
                <button type="button" className="ad-button" onClick={() => setRemovingConflict(conflict)}>
                  <Trash2 size={16}/>{t("organization.orgRoles.removeHolder")}
                </button>
              </td>}
            </tr>)}</tbody>
          </table></div>)}
    </section>

    {(creatingRole || editingRole) && <OrgRoleDialog
      role={editingRole}
      onClose={() => { setCreatingRole(false); setEditingRole(undefined); }}
      onSaved={() => { setCreatingRole(false); setEditingRole(undefined); reloadAll(); }}
    />}

    {deletingRole && <FormDialog
      title={t("organization.orgRoles.deleteTitle", { name: deletingRole.name })}
      action={t("organization.orgRoles.delete")}
      destructive
      onClose={() => setDeletingRole(undefined)}
      onSubmit={() => capability(orgRoleCapabilities.delete.id, { id: deletingRole.id }).then(() => {
        setDeletingRole(undefined);
        reloadAll();
      }, (error: unknown) => {
        setActionError(refusal(error));
        throw error;
      })}>
      <p>{t("organization.orgRoles.deleteLead")}</p>
    </FormDialog>}

    {assigningHolder && <AssignHolderDialog
      roles={roleList}
      members={activeMembers}
      departments={activeDepartments}
      onClose={() => setAssigningHolder(false)}
      onSaved={() => { setAssigningHolder(false); reloadAll(); }}
    />}

    {removingHolder && <FormDialog
      title={t("organization.orgRoles.removeHolderTitle", { name: removingHolder.userName ?? removingHolder.userId })}
      action={t("organization.orgRoles.removeHolder")}
      destructive
      onClose={() => setRemovingHolder(undefined)}
      onSubmit={() => capability(orgRoleCapabilities.holderRemove.id, { id: removingHolder.id }).then(() => {
        setRemovingHolder(undefined);
        reloadAll();
      }, (error: unknown) => {
        setActionError(refusal(error));
        throw error;
      })}>
      <p>{t("organization.orgRoles.removeHolderLead")}</p>
    </FormDialog>}

    {addingConflict && <AddConflictDialog
      roles={roleList}
      onClose={() => setAddingConflict(false)}
      onSaved={() => { setAddingConflict(false); reloadAll(); }}
    />}

    {removingConflict && <FormDialog
      title={t("organization.orgRoles.sodRemoveTitle")}
      action={t("organization.orgRoles.removeHolder")}
      destructive
      onClose={() => setRemovingConflict(undefined)}
      onSubmit={() => capability(orgRoleCapabilities.conflictRemove.id, { id: removingConflict.id }).then(() => {
        setRemovingConflict(undefined);
        reloadAll();
      }, (error: unknown) => {
        setActionError(refusal(error));
        throw error;
      })}>
      <p>{t("organization.orgRoles.sodRemoveLead")}</p>
    </FormDialog>}

    {importingCsv && <OrgRoleCsvDialog
      onClose={() => setImportingCsv(false)}
      onApplied={() => { setImportingCsv(false); reloadAll(); }}
    />}
  </>;
}

function OrgRoleDialog({ role, onClose, onSaved }: {
  role?: OrganizationRole;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [limitAmount, setLimitAmount] = useState(role?.approvalLimit ? String(role.approvalLimit.amount) : "");
  const [limitCurrency, setLimitCurrency] = useState(role?.approvalLimit?.currency ?? "USD");

  const parsedLimit = (): ApprovalLimit | null | undefined => {
    const trimmed = limitAmount.trim();
    if (!trimmed) return role?.approvalLimit ? null : undefined;
    return { amount: Number(trimmed), currency: limitCurrency.trim().toUpperCase() };
  };

  return <FormDialog
    title={role ? t("organization.orgRoles.editTitle", { name: role.name }) : t("organization.orgRoles.create")}
    action={t("organization.save")}
    disabled={!name.trim() || (Boolean(limitAmount.trim()) && (!Number.isFinite(Number(limitAmount)) || Number(limitAmount) < 0 || !/^[A-Za-z]{3}$/.test(limitCurrency.trim())))}
    onClose={onClose}
    onSubmit={() => {
      const approvalLimit = parsedLimit();
      return role
        ? capability(orgRoleCapabilities.update.id, {
            id: role.id,
            name: name.trim(),
            description: description.trim(),
            ...(approvalLimit !== undefined ? { approvalLimit } : {}),
            expectedVersion: role.version,
          }).then(onSaved)
        : capability(orgRoleCapabilities.create.id, {
            name: name.trim(),
            description: description.trim(),
            ...(approvalLimit ? { approvalLimit } : {}),
          }).then(onSaved);
    }}>
    <label className="og-field">
      {t("organization.name")}
      <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder={t("organization.orgRoles.namePlaceholder")} required/>
    </label>
    <label className="og-field">
      {t("organization.description")}
      <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={400}/>
    </label>
    <div className="og-attr-grid">
      <label className="og-field">
        {t("organization.orgRoles.limitAmount")}
        <input type="number" min="0" step="any" value={limitAmount} onChange={(e) => setLimitAmount(e.target.value)} placeholder="50000"/>
      </label>
      <label className="og-field">
        {t("organization.orgRoles.limitCurrency")}
        <input value={limitCurrency} onChange={(e) => setLimitCurrency(e.target.value.toUpperCase())} maxLength={3} placeholder={t("organization.orgRoles.limitCurrencyPlaceholder")}/>
      </label>
    </div>
    <p className="og-hint">{t("organization.orgRoles.limitHint")}</p>
  </FormDialog>;
}

function AssignHolderDialog({ roles, members, departments, onClose, onSaved }: {
  roles: OrganizationRole[];
  members: Member[];
  departments: Department[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [roleId, setRoleId] = useState(roles[0]?.id ?? "");
  const [userId, setUserId] = useState("");
  const [departmentId, setDepartmentId] = useState("");
  const [scope, setScope] = useState<OrganizationRoleScope>("department_and_below");

  return <FormDialog
    title={t("organization.orgRoles.assignHolder")}
    action={t("organization.save")}
    disabled={!roleId || !userId}
    onClose={onClose}
    onSubmit={() => capability(orgRoleCapabilities.holderAssign.id, {
      roleId,
      userId,
      departmentId: departmentId || null,
      scope: departmentId ? scope : "department_and_below",
    }).then(onSaved)}>
    <label className="og-field">
      {t("organization.role")}
      <SelectControl value={roleId} onChange={(e) => setRoleId(e.target.value)} required>
        {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.orgRoles.holderPerson")}
      <SelectControl value={userId} onChange={(e) => setUserId(e.target.value)} required>
        <option value="">{t("organization.adminscopes.choosePrincipal")}</option>
        {members.map((m) => <option key={m.userId} value={m.userId}>{m.email ? `${m.name} (${m.email})` : m.name}</option>)}
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.orgRoles.department")}
      <SelectControl value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
        <option value="">{t("organization.orgRoles.rootDefault")}</option>
        {departments.map((d) => <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>)}
      </SelectControl>
    </label>
    {departmentId && <label className="og-field">
      {t("organization.orgRoles.inheritanceScope")}
      <SelectControl value={scope} onChange={(e) => setScope(e.target.value as OrganizationRoleScope)}>
        <option value="department_and_below">{t("organization.orgRoles.scopeAndBelow")}</option>
        <option value="department_only">{t("organization.orgRoles.scopeOnly")}</option>
      </SelectControl>
    </label>}
  </FormDialog>;
}

function AddConflictDialog({ roles, onClose, onSaved }: {
  roles: OrganizationRole[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [roleAId, setRoleAId] = useState(roles[0]?.id ?? "");
  const [roleBId, setRoleBId] = useState(roles[1]?.id ?? "");
  const [reason, setReason] = useState("");

  return <FormDialog
    title={t("organization.orgRoles.sodAdd")}
    action={t("organization.save")}
    disabled={!roleAId || !roleBId || roleAId === roleBId}
    onClose={onClose}
    onSubmit={() => capability(orgRoleCapabilities.conflictAdd.id, {
      roleAId,
      roleBId,
      reason: reason.trim(),
    }).then(onSaved)}>
    <label className="og-field">
      {t("organization.orgRoles.sodRoleA")}
      <SelectControl value={roleAId} onChange={(e) => setRoleAId(e.target.value)} required>
        {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.orgRoles.sodRoleB")}
      <SelectControl value={roleBId} onChange={(e) => setRoleBId(e.target.value)} required>
        {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.orgRoles.sodReason")}
      <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={ORG_ROLE_REASON_MAX} placeholder={t("organization.orgRoles.sodReasonPlaceholder")}/>
    </label>
  </FormDialog>;
}

function OrgRoleCsvDialog({ onClose, onApplied }: {
  onClose: () => void;
  onApplied: () => void;
}) {
  const t = useT();
  const refusal = useRefusal();
  const [csv, setCsv] = useState("role,email,department_path,scope\n");
  const [preview, setPreview] = useState<OrgRoleCsvImportResult>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const run = async (dryRun: boolean) => {
    setBusy(true);
    setError("");
    try {
      const result = await capability<OrgRoleCsvImportResult>(orgRoleCapabilities.importCsv.id, { csv, dryRun });
      setPreview(result);
      if (!dryRun && result.errors === 0) onApplied();
    } catch (failure) {
      setError(refusal(failure));
    } finally {
      setBusy(false);
    }
  };

  return <Modal className="file-dialog og-csv-dialog" labelledBy="og-orgrole-csv-title" onClose={onClose}>
    <div className="og-csv-body">
      <h2 id="og-orgrole-csv-title">{t("organization.orgRoles.csvTitle")}</h2>
      <p className="ad-lead">{t("organization.orgRoles.csvLead")}</p>
      <label className="og-field">
        {t("organization.orgRoles.csvLabel")}
        <textarea rows={6} value={csv} onChange={(e) => { setCsv(e.target.value); setPreview(undefined); }}/>
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      {preview && <div className="og-csv-preview">
        <p className="og-csv-summary">
          {t("organization.orgRoles.csvSummary", {
            total: preview.totalRows,
            assigned: preview.assigned,
            unchanged: preview.unchanged,
            errors: preview.errors,
          })}
        </p>
        {preview.rows.length > 0 && <div className="og-csv-table-wrap">
          <table className="ad-table og-table">
            <thead><tr>
              <th>#</th>
              <th>{t("organization.role")}</th>
              <th>{t("organization.email")}</th>
              <th>{t("organization.orgRoles.department")}</th>
              <th>{t("organization.status")}</th>
            </tr></thead>
            <tbody>{preview.rows.map((row) => <tr key={row.row}>
              <td>{row.row}</td>
              <td>{row.role}</td>
              <td>{row.email}</td>
              <td>{row.departmentPath}</td>
              <td>{row.error ?? row.action}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </div>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("organization.cancel")}</button>
        <button type="button" className="text-button" disabled={busy || !csv.trim()} onClick={() => void run(true)}>
          {t("organization.orgRoles.csvPreview")}
        </button>
        <button type="button" className="text-button" disabled={busy || !preview || preview.assigned === 0} onClick={() => void run(false)}>
          {t("organization.orgRoles.csvApply")}
        </button>
      </div>
    </div>
  </Modal>;
}
