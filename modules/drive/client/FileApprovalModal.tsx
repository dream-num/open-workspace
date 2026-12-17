import { useEffect, useState } from "react";
import type {
  DriveApprovalPolicy, FileApprovalMode, FileApprovalTarget, FileApprovalTargetKind, FileApprovalView,
} from "@open-workspace/core/drive-approvals";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { ArrowDown, ArrowUp, Plus, X } from "@open-workspace/client-core/ui/icons";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { SelectControl } from "@open-workspace/client-core/ui/Select";

interface OrgMember { userId: string; name: string; email?: string; role: string; state: string }
interface OrgGroup { departmentId?: string; includeDescendants?: boolean; policyOnly?: boolean; id: string; name: string; kind?: string }
interface OrgDepartment { id: string; name: string; displayPath?: string }

interface DraftApprover {
  key: string;
  target: FileApprovalTarget;
  label: string;
  userName?: string;
}

export interface FileApprovalModalProps {
  file: WorkspaceFile;
  policy?: DriveApprovalPolicy;
  onClose: () => void;
  onRequested: (approval: FileApprovalView) => void;
}

export default function FileApprovalModal({ file, policy, onClose, onRequested }: FileApprovalModalProps) {
  const t = useT();
  const session = useSession();
  const selfId = session?.principal?.user?.id;
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [groups, setGroups] = useState<OrgGroup[]>([]);
  const [departments, setDepartments] = useState<OrgDepartment[]>([]);
  const [targetKind, setTargetKind] = useState<FileApprovalTargetKind>("user");
  const [selectedUserId, setSelectedUserId] = useState("");
  const [selectedGroupId, setSelectedGroupId] = useState("");
  const selectedGroup = groups.find(group => group.id === selectedGroupId);
  const alternate = selectedGroup?.departmentId && groups.find(group => group.departmentId === selectedGroup.departmentId
    && group.includeDescendants !== selectedGroup.includeDescendants);
  const [selectedDeptId, setSelectedDeptId] = useState("");
  const [requireAll, setRequireAll] = useState(false);
  const [externalEmail, setExternalEmail] = useState("");
  const [externalName, setExternalName] = useState("");
  const [approvers, setApprovers] = useState<DraftApprover[]>([]);
  const [mode, setMode] = useState<FileApprovalMode>("parallel");
  const [message, setMessage] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [lockOnRequest, setLockOnRequest] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void callCapability<OrgMember[]>("organization.member.list", {})
      .then((list) => { if (active) setMembers(list.filter((m) => m.state === "active")); })
      .catch(() => undefined);
    void callCapability<OrgGroup[]>("organization.group.list", {})
      .then((list) => { if (active) setGroups(list.filter(group => !group.policyOnly)); })
      .catch(() => undefined);
    void callCapability<{ departments: OrgDepartment[] }>("organization.department.list", {})
      .then((res) => { if (active) setDepartments(res.departments ?? []); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  const allowExternal = policy?.allowExternalApprovers === true;
  const selectableMembers = members
    .filter((m) => !selfId || m.userId !== selfId)
    .filter((m) => allowExternal || m.role !== "guest");
  const todayLocal = (() => {
    const nowDate = new Date();
    const y = nowDate.getFullYear();
    const m = String(nowDate.getMonth() + 1).padStart(2, "0");
    const d = String(nowDate.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  })();

  function addApprover() {
    setError("");
    if (targetKind === "user") {
      if (!selectedUserId) { setError(t("drive.approvals.errorSelectPerson")); return; }
      const member = members.find((m) => m.userId === selectedUserId);
      setApprovers((prev) => [...prev, {
        key: `user:${selectedUserId}:${Date.now()}`,
        target: { kind: "user", userId: selectedUserId },
        label: member ? `${member.name}${member.email ? ` (${member.email})` : ""}` : selectedUserId,
        userName: member?.name,
      }]);
      setSelectedUserId("");
      return;
    }
    if (targetKind === "group") {
      if (!selectedGroupId) { setError(t("drive.approvals.errorSelectGroup")); return; }
      const grp = groups.find((g) => g.id === selectedGroupId);
      setApprovers((prev) => [...prev, {
        key: `group:${selectedGroupId}:${Date.now()}`,
        target: { kind: "group", groupId: selectedGroupId, ...(requireAll ? { requireAll: true } : {}) },
        label: `${grp?.name ?? selectedGroupId}${requireAll ? ` (${t("drive.approvals.allMembers")})` : ""}`,
      }]);
      setSelectedGroupId("");
      setRequireAll(false);
      return;
    }
    if (targetKind === "manager") {
      setApprovers((prev) => [...prev, {
        key: `manager:${Date.now()}`,
        target: { kind: "manager", level: 1 },
        label: t("drive.approvals.target.manager"),
      }]);
      return;
    }
    if (targetKind === "department_head") {
      const dept = departments.find((d) => d.id === selectedDeptId);
      setApprovers((prev) => [...prev, {
        key: `dept:${selectedDeptId || "own"}:${Date.now()}`,
        target: {
          kind: "department_head",
          ...(selectedDeptId ? { departmentId: selectedDeptId } : {}),
          ...(requireAll ? { requireAll: true } : {}),
        },
        label: dept ? t("drive.approvals.deptHeadNamed", { name: dept.name }) : t("drive.approvals.deptHeadOwn"),
      }]);
      setSelectedDeptId("");
      setRequireAll(false);
      return;
    }
    if (targetKind === "external") {
      const email = externalEmail.trim();
      if (!email) { setError(t("drive.approvals.errorExternalEmail")); return; }
      setApprovers((prev) => [...prev, {
        key: `ext:${email}:${Date.now()}`,
        target: { kind: "external", email, ...(externalName.trim() ? { name: externalName.trim() } : {}) },
        label: externalName.trim() ? `${externalName.trim()} (${email})` : email,
      }]);
      setExternalEmail("");
      setExternalName("");
    }
  }

  function moveStep(index: number, delta: -1 | 1) {
    const next = index + delta;
    if (next < 0 || next >= approvers.length) return;
    setApprovers((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(next, 0, item);
      return copy;
    });
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!approvers.length) {
      setError(t("drive.approvals.errorNoApprovers"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const dueAt = dueDate ? new Date(`${dueDate}T23:59:59`).getTime() : undefined;
      const created = await callCapability<FileApprovalView>("drive.approval.request", {
        fileId: file.id,
        approvers: approvers.map((a) => a.target),
        mode,
        ...(message.trim() ? { message: message.trim() } : {}),
        ...(dueAt && Number.isFinite(dueAt) ? { dueAt } : {}),
        lockOnRequest,
      });
      onRequested(created);
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  return <Modal className="dr-approval-modal" labelledBy="dr-approval-modal-title" onClose={onClose}>
    <h2 id="dr-approval-modal-title">{t("drive.approvals.requestTitle")}</h2>
    <p className="dr-approval-subtitle"><UserText>{file.name}</UserText></p>
    {error && <p className="dr-labels-error" role="alert">{error}</p>}

    <form className="dr-approval-form" onSubmit={submit}>
      <fieldset className="dr-approval-fieldset">
        <legend>{t("drive.approvals.addApprovers")}</legend>
        <div className="dr-approval-picker">
          <SelectControl aria-label={t("drive.approvals.approverType")} value={targetKind} onChange={(e) => { setTargetKind(e.target.value as FileApprovalTargetKind); setError(""); }}>
            <option value="user">{t("drive.approvals.target.user")}</option>
            <option value="group">{t("drive.approvals.target.group")}</option>
            <option value="manager">{t("drive.approvals.target.manager")}</option>
            {departments.length > 0 && <option value="department_head">{t("drive.approvals.target.departmentHead")}</option>}
            <option value="external" disabled={!allowExternal}>{t("drive.approvals.target.external")}</option>
          </SelectControl>

          {targetKind === "user" && <SelectControl aria-label={t("drive.approvals.selectPerson")} value={selectedUserId} onChange={(e) => setSelectedUserId(e.target.value)}>
            <option value="">{t("drive.approvals.selectPersonPlaceholder")}</option>
            {selectableMembers.map((m) => <option key={m.userId} value={m.userId}>{m.name}{m.email ? ` (${m.email})` : ""}</option>)}
          </SelectControl>}

          {targetKind === "group" && <SelectControl aria-label={t("drive.approvals.selectGroup")} value={selectedGroupId} onChange={(e) => setSelectedGroupId(e.target.value)}>
            <option value="">{t("drive.approvals.selectGroupPlaceholder")}</option>
            {groups.filter(group => group.kind !== "department" || group.includeDescendants || group.id === selectedGroupId)
              .filter(group => !selectedGroup?.departmentId || group.departmentId !== selectedGroup.departmentId || group.id === selectedGroupId)
              .map(group => <option key={group.id} value={group.id}>{group.kind === "department"
                ? group.name.replace(/ (?:and below|\(direct only\))$/, "") : group.name}</option>)}
          </SelectControl>}

          {targetKind === "department_head" && <SelectControl aria-label={t("drive.approvals.selectDepartment")} value={selectedDeptId} onChange={(e) => setSelectedDeptId(e.target.value)}>
            <option value="">{t("drive.approvals.deptHeadOwn")}</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>)}
          </SelectControl>}

          {targetKind === "external" && <>
            <input type="email" aria-label={t("drive.approvals.externalEmail")} placeholder={t("drive.approvals.externalEmailPlaceholder")}
              value={externalEmail} onChange={(e) => setExternalEmail(e.target.value)}/>
            <input type="text" aria-label={t("drive.approvals.externalName")} placeholder={t("drive.approvals.externalNamePlaceholder")}
              value={externalName} onChange={(e) => setExternalName(e.target.value)}/>
          </>}

          <button type="button" className="dr-approval-add-btn" onClick={addApprover}>
            <Plus size={16}/>{t("drive.approvals.add")}
          </button>
        </div>

        {targetKind === "group" && alternate && <label className="dr-approval-check">
          <Checkbox checked={Boolean(selectedGroup?.includeDescendants)} onChange={() => setSelectedGroupId(alternate.id)}/>
          {t("workspace.people.includeDepartments")}
        </label>}
        {(targetKind === "group" || targetKind === "department_head") && (
          <label className="dr-approval-check">
            <input type="checkbox" checked={requireAll} onChange={(e) => setRequireAll(e.target.checked)}/>
            <span>{t("drive.approvals.requireAll")}</span>
          </label>
        )}

        {!allowExternal && <p className="dr-approval-hint">{policy?.externalReason ?? t("drive.approvals.externalDisabledHint")}</p>}

        {approvers.length > 0 && <ol className="dr-approval-step-list">
          {approvers.map((entry, idx) => <li key={entry.key} className="dr-approval-step-row">
            <span className="dr-approval-step-num">{idx + 1}</span>
            <span className="dr-approval-step-label">
              {entry.target.kind === "user"
                ? <PersonChip id={entry.target.userId} name={entry.userName ?? entry.label} size={20}/>
                : <UserText>{entry.label}</UserText>}
            </span>
            <span className="dr-approval-step-controls">
              {mode === "sequential" && <>
                <button type="button" aria-label={t("drive.approvals.moveUp")} disabled={idx === 0} onClick={() => moveStep(idx, -1)}><ArrowUp size={14}/></button>
                <button type="button" aria-label={t("drive.approvals.moveDown")} disabled={idx === approvers.length - 1} onClick={() => moveStep(idx, 1)}><ArrowDown size={14}/></button>
              </>}
              <button type="button" aria-label={t("drive.approvals.removeApprover")} onClick={() => setApprovers((prev) => prev.filter((item) => item.key !== entry.key))}><X size={14}/></button>
            </span>
          </li>)}
        </ol>}
      </fieldset>

      <div className="dr-approval-row-grid">
        <label className="dr-labels-field">
          <span>{t("drive.approvals.order")}</span>
          <SelectControl aria-label={t("drive.approvals.order")} value={mode} onChange={(e) => setMode(e.target.value as FileApprovalMode)}>
            <option value="parallel">{t("drive.approvals.mode.parallel")}</option>
            <option value="sequential">{t("drive.approvals.mode.sequential")}</option>
          </SelectControl>
        </label>
        <label className="dr-labels-field">
          <span>{t("drive.approvals.dueDate")}</span>
          <input type="date" min={todayLocal} aria-label={t("drive.approvals.dueDate")} value={dueDate} onChange={(e) => setDueDate(e.target.value)}/>
        </label>
      </div>

      <label className="dr-labels-field">
        <span>{t("drive.approvals.message")}</span>
        <textarea rows={2} aria-label={t("drive.approvals.message")} placeholder={t("drive.approvals.messagePlaceholder")}
          value={message} onChange={(e) => setMessage(e.target.value)}/>
      </label>

      <label className="dr-approval-check">
        <input type="checkbox" checked={lockOnRequest} onChange={(e) => setLockOnRequest(e.target.checked)}/>
        <span>{t("drive.approvals.lockOnRequest")}</span>
      </label>

      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("drive.approvals.cancel")}</button>
        <button type="submit" className="primary" disabled={busy || approvers.length === 0}>{t("drive.approvals.sendRequest")}</button>
      </div>
    </form>
  </Modal>;
}
